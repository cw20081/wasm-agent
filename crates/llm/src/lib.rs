//! Provider configuration/validation, redacted HTTP transport types, SSE utilities and catalogs.
//! Conversation and tool request/response formats are delegated to pinned Goose functions in
//! `wire`; there is no independent provider wire-format implementation or network I/O here.

use serde::{Deserialize, Serialize};
use serde_json::Value;
#[cfg(test)]
use serde_json::json;
use zeroize::Zeroize;

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum LlmError {
    #[error("bad base_url: {0}")]
    BadUrl(&'static str),
    #[error("API key is empty or contains characters not allowed in an HTTP header")]
    BadKey,
    #[error("model name is empty")]
    EmptyModel,
    #[error("chat history has no user/assistant messages")]
    EmptyHistory,
    #[error("API error {status}: {message}")]
    Api { status: u16, message: String },
    #[error("unexpected response: {0}")]
    Parse(&'static str),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProviderKind {
    OpenAi,
    Anthropic,
    ChatGptPlan,
    Google,
    OpenRouter,
    Responses,
}

impl ProviderKind {
    pub fn label(self) -> &'static str {
        match self {
            Self::OpenAi => "OpenAI-style",
            Self::Anthropic => "Anthropic",
            Self::ChatGptPlan => "ChatGPT 訂閱方案",
            Self::Google => "Google Gemini",
            Self::OpenRouter => "OpenRouter",
            Self::Responses => "OpenAI Responses",
        }
    }

    pub fn default_base_url(self) -> &'static str {
        match self {
            Self::OpenAi => "https://api.openai.com/v1",
            Self::Anthropic => "https://api.anthropic.com",
            Self::ChatGptPlan | Self::Responses => "https://api.openai.com/v1",
            Self::Google => "https://generativelanguage.googleapis.com/v1beta",
            Self::OpenRouter => "https://openrouter.ai/api/v1",
        }
    }
}

fn default_requires_auth() -> bool {
    true
}

fn default_extension_id() -> String {
    "auto".into()
}

fn default_max_tokens() -> u32 {
    1024
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ProviderConfig {
    pub kind: ProviderKind,
    pub base_url: String,
    pub model: String,
    /// Optional decision API profile; chat providers leave this unset.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision_api: Option<String>,
    /// Required by Anthropic; ignored for OpenAI-style (some newer OpenAI models
    /// reject the legacy `max_tokens` field, so it is simply not sent).
    #[serde(default = "default_max_tokens")]
    pub max_tokens: u32,
    #[serde(default)]
    pub context_limit: Option<usize>,
    #[serde(default)]
    pub system: Option<String>,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    pub extension_proxy: bool,
    #[serde(default)]
    pub userscript_proxy: bool,
    #[serde(default)]
    pub device_login: bool,
    #[serde(default = "default_requires_auth")]
    pub requires_auth: bool,
    #[serde(default = "default_extension_id")]
    pub extension_id: String,
    #[serde(default)]
    pub thinking_budget: Option<u32>,
    #[serde(default)]
    pub disable_prompt_cache: bool,
    #[serde(default)]
    pub preserve_thinking: bool,
    /// Per-turn override only (recipe settings); never persisted by the
    /// settings UI. Serialized so the worker config can carry it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub temperature: Option<f32>,
}

impl ProviderConfig {
    pub fn new(kind: ProviderKind, model: impl Into<String>) -> Self {
        Self {
            kind,
            base_url: kind.default_base_url().to_owned(),
            model: model.into(),
            decision_api: None,
            max_tokens: default_max_tokens(),
            context_limit: None,
            system: None,
            reasoning_effort: None,
            extension_proxy: false,
            userscript_proxy: false,
            device_login: false,
            requires_auth: true,
            extension_id: default_extension_id(),
            thinking_budget: None,
            disable_prompt_cache: false,
            preserve_thinking: false,
            temperature: None,
        }
    }

    pub fn validate_secret(&self, secret: &str) -> Result<(), LlmError> {
        if !self.requires_auth && self.kind != ProviderKind::ChatGptPlan && secret.is_empty() {
            return Ok(());
        }
        validate_provider_secret(self.kind, secret)
    }

    /// Validate everything that can be checked without the network.
    pub fn validate(&self) -> Result<(), LlmError> {
        normalize_base_url(&self.base_url)?;
        if let Some(effort) = &self.reasoning_effort {
            if !["none", "minimal", "low", "medium", "high", "xhigh"].contains(&effort.as_str()) {
                return Err(LlmError::Parse("invalid reasoning effort"));
            }
        }
        if self.kind == ProviderKind::ChatGptPlan && self.base_url != self.kind.default_base_url() {
            return Err(LlmError::BadUrl("ChatGPT plan endpoint is fixed"));
        }
        if self.extension_proxy && self.kind != ProviderKind::ChatGptPlan {
            validate_provider_secret(ProviderKind::ChatGptPlan, &self.extension_id)?;
        }
        if self.model.trim().is_empty() {
            return Err(LlmError::EmptyModel);
        }
        if let Some(t) = self.temperature {
            if !t.is_finite() || !(0.0..=2.0).contains(&t) {
                return Err(LlmError::Parse("invalid temperature"));
            }
        }
        if self.context_limit == Some(0) {
            return Err(LlmError::Parse("invalid context limit"));
        }
        if self.max_tokens == 0 || self.max_tokens > i32::MAX as u32 {
            return Err(LlmError::Parse("invalid output token limit"));
        }
        if let Some(budget) = self.thinking_budget {
            if !matches!(self.kind, ProviderKind::Anthropic | ProviderKind::Google)
                || budget >= self.max_tokens
            {
                return Err(LlmError::Parse(
                    "thinking budget must be below output token limit and supported by provider",
                ));
            }
        }
        if self.kind == ProviderKind::Google
            && (self.model.trim_start_matches("models/").is_empty()
                || !self
                    .model
                    .trim_start_matches("models/")
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-._".contains(&b)))
        {
            return Err(LlmError::Parse("invalid Gemini model name"));
        }
        Ok(())
    }
}

/// The ChatGPT profile holds an extension routing ID, never an OAuth token in this field.
pub fn validate_provider_secret(kind: ProviderKind, value: &str) -> Result<(), LlmError> {
    validate_api_key(value)?;
    if kind == ProviderKind::ChatGptPlan
        && value != "auto"
        && !((value.len() == 32 && value.bytes().all(|b| (b'a'..=b'p').contains(&b)))
            || value == "wasm-agent@local")
    {
        return Err(LlmError::Parse(
            "extension id must be auto, a Chrome id, or wasm-agent@local",
        ));
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    System,
    User,
    Assistant,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatMessage {
    pub role: Role,
    pub content: String,
}

impl ChatMessage {
    pub fn user(content: impl Into<String>) -> Self {
        Self {
            role: Role::User,
            content: content.into(),
        }
    }
    pub fn assistant(content: impl Into<String>) -> Self {
        Self {
            role: Role::Assistant,
            content: content.into(),
        }
    }
}

pub mod catalog;
pub mod sse;
pub mod wire;
// Reuse the pinned upstream OpenRouter adapter without compiling native ApiClient/providers.
pub use goose_provider_types::{conversation, formats, model, thinking};
#[path = "../../../vendor/goose-providers/src/openrouter_format.rs"]
pub mod openrouter_format;

pub fn models_request(
    cfg: &ProviderConfig,
    api_key: &str,
    page: Option<&str>,
) -> Result<HttpRequest, LlmError> {
    let mut req = build_raw_request(cfg, &Value::Null, api_key)?;
    let base = request_base_url(cfg)?;
    req.url = format!(
        "{base}/{}",
        if cfg.kind == ProviderKind::Anthropic {
            "v1/models"
        } else {
            "models"
        }
    );
    if let Some(page) = page {
        // No provider-supplied URLs are followed; only a cursor is attached to the fixed URL.
        let encoded: String = page
            .bytes()
            .map(|b| {
                if b.is_ascii_alphanumeric() || b"-._~".contains(&b) {
                    (b as char).to_string()
                } else {
                    format!("%{b:02X}")
                }
            })
            .collect();
        req.url.push_str(&format!(
            "?{}={encoded}",
            if cfg.kind == ProviderKind::Google {
                "pageToken"
            } else {
                "after_id"
            }
        ));
    }
    req.body.clear();
    Ok(req)
}

pub struct Header {
    pub name: &'static str,
    pub value: String,
    /// Secret values are zeroized when the request is dropped.
    pub secret: bool,
}

/// A fully-built POST request. Contains the API key in a header, so it is
/// redacted in `Debug` and wiped on `Drop`. Keep its lifetime as short as possible.
pub struct HttpRequest {
    pub url: String,
    pub headers: Vec<Header>,
    pub body: Vec<u8>,
}

impl Drop for HttpRequest {
    fn drop(&mut self) {
        self.body.zeroize();
        for h in &mut self.headers {
            if h.secret {
                h.value.zeroize();
            }
        }
    }
}

impl std::fmt::Debug for HttpRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let headers: Vec<String> = self
            .headers
            .iter()
            .map(|h| {
                format!(
                    "{}: {}",
                    h.name,
                    if h.secret { "<redacted>" } else { &h.value }
                )
            })
            .collect();
        f.debug_struct("HttpRequest")
            .field("url", &self.url)
            .field("headers", &headers)
            .field("body_len", &self.body.len())
            .finish()
    }
}

/// Only `https://` is accepted, except plain `http://` to loopback (local
/// model servers) and custom connection-proxy schemes (e.g. `tail://`),
/// which a registered proxy plugin carries; the host authorizes the
/// destination and warns that credentials pass through the plugin before
/// any request is sent. Refusing cleartext to remote hosts keeps the API
/// key off the wire. Returns the URL without a trailing slash.
pub fn normalize_base_url(raw: &str) -> Result<String, LlmError> {
    let url = raw.trim().trim_end_matches('/');
    let (scheme_is_https, rest) = if let Some(r) = url.strip_prefix("https://") {
        (true, r)
    } else if let Some(r) = url.strip_prefix("http://") {
        (false, r)
    } else if let Some((scheme, r)) = url.split_once("://") {
        let scheme = scheme.to_ascii_lowercase();
        let valid = !scheme.is_empty()
            && scheme.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
            && scheme
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
            && !matches!(
                scheme.as_str(),
                "ws" | "wss" | "file" | "data" | "blob" | "javascript" | "about" | "chrome"
                    | "chrome-extension" | "moz-extension" | "view-source" | "ftp" | "mailto"
                    | "tel" | "ssh" | "git"
            );
        if !valid {
            return Err(LlmError::BadUrl("must start with https://"));
        }
        // Proxy-carried: transport security is the plugin's tunnel, and the
        // destination card names the carrying plugin before credentials move.
        (true, r)
    } else {
        return Err(LlmError::BadUrl("must start with https://"));
    };

    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    if authority.is_empty() {
        return Err(LlmError::BadUrl("missing host"));
    }
    if authority.contains('@') {
        return Err(LlmError::BadUrl("credentials in URL are not allowed"));
    }
    if scheme_is_https {
        return Ok(url.to_owned());
    }

    let host = if authority.starts_with('[') {
        authority.find(']').map_or(authority, |i| &authority[..=i])
    } else {
        authority.split(':').next().unwrap_or(authority)
    };
    if matches!(host, "localhost" | "127.0.0.1" | "[::1]") {
        Ok(url.to_owned())
    } else {
        Err(LlmError::BadUrl(
            "plain http:// is only allowed for localhost",
        ))
    }
}

/// API keys are printable ASCII. Rejecting everything else also rules out
/// CR/LF header-injection through a pasted key.
pub fn validate_api_key(api_key: &str) -> Result<(), LlmError> {
    if api_key.is_empty() || !api_key.chars().all(|c| c.is_ascii_graphic()) {
        return Err(LlmError::BadKey);
    }
    Ok(())
}

pub fn build_request(
    cfg: &ProviderConfig,
    history: &[ChatMessage],
    api_key: &str,
) -> Result<HttpRequest, LlmError> {
    cfg.validate()?;
    cfg.validate_secret(api_key)?;
    let mut body = text_request_body(cfg, history)?;
    if cfg.kind != ProviderKind::Google {
        body["stream"] = false.into();
        if let Some(body) = body.as_object_mut() {
            body.remove("stream_options");
        }
    }
    let mut req = build_raw_request(cfg, &body, api_key)?;
    if cfg.kind == ProviderKind::Google {
        req.url = req
            .url
            .replace(":streamGenerateContent?alt=sse", ":generateContent");
    }
    Ok(req)
}

/// Format a text-only inference request without conversation tools.
pub fn text_request_body(cfg: &ProviderConfig, history: &[ChatMessage]) -> Result<Value, LlmError> {
    if !history.iter().any(|m| m.role != Role::System) {
        return Err(LlmError::EmptyHistory);
    }
    let messages: Vec<_> = history
        .iter()
        .filter(|m| m.role != Role::System)
        .map(|m| {
            let msg = if m.role == Role::User {
                goose_provider_types::conversation::message::Message::user()
            } else {
                goose_provider_types::conversation::message::Message::assistant()
            };
            msg.with_text(&m.content)
        })
        .collect();
    let system = cfg
        .system
        .iter()
        .map(String::as_str)
        .chain(
            history
                .iter()
                .filter(|m| m.role == Role::System)
                .map(|m| m.content.as_str()),
        )
        .collect::<Vec<_>>()
        .join("\n\n");
    wire::request(cfg, &system, &messages, &[])
        .map_err(|_| LlmError::Parse("Goose request formatting failed"))
}

fn request_base_url(cfg: &ProviderConfig) -> Result<String, LlmError> {
    let base = normalize_base_url(&cfg.base_url)?;
    // A saved profile can also be selected for the independent decision API.
    if cfg.kind == ProviderKind::OpenAi {
        if let Ok(mut url) = url::Url::parse(&base)
            && url.host_str() == Some("integrate.api.nvidia.com")
            && matches!(url.path(), "/" | "/v1" | "/v1/systemone" | "/v1/chat/completions")
            && url.query().is_none()
            && url.fragment().is_none()
        {
            url.set_path("/v1");
            return Ok(url.into());
        }
    }
    Ok(base)
}

/// Attach credentials and the fixed route to a body created by Goose.
pub fn build_raw_request(
    cfg: &ProviderConfig,
    body: &Value,
    api_key: &str,
) -> Result<HttpRequest, LlmError> {
    cfg.validate()?;
    cfg.validate_secret(api_key)?;
    let base = request_base_url(cfg)?;
    let json_header = Header {
        name: "content-type",
        value: "application/json".into(),
        secret: false,
    };

    let (url, headers) = match cfg.kind {
        ProviderKind::ChatGptPlan => {
            return Err(LlmError::Parse(
                "ChatGPT credentials may only be used through the extension bridge",
            ));
        }
        ProviderKind::OpenAi | ProviderKind::OpenRouter => (
            format!("{base}/chat/completions"),
            vec![
                Header {
                    name: "authorization",
                    value: format!("Bearer {api_key}"),
                    secret: true,
                },
                json_header,
            ],
        ),
        ProviderKind::Responses => (
            format!("{base}/responses"),
            vec![
                Header {
                    name: "authorization",
                    value: format!("Bearer {api_key}"),
                    secret: true,
                },
                json_header,
            ],
        ),
        ProviderKind::Google => (
            format!(
                "{base}/models/{}:streamGenerateContent?alt=sse",
                cfg.model.trim_start_matches("models/")
            ),
            vec![
                Header {
                    name: "x-goog-api-key",
                    value: api_key.to_owned(),
                    secret: true,
                },
                json_header,
            ],
        ),
        ProviderKind::Anthropic => (
            format!("{base}/v1/messages"),
            vec![
                Header {
                    name: "x-api-key",
                    value: api_key.to_owned(),
                    secret: true,
                },
                Header {
                    name: "anthropic-version",
                    value: "2023-06-01".into(),
                    secret: false,
                },
                // Required for CORS when calling api.anthropic.com straight from a browser.
                Header {
                    name: "anthropic-dangerous-direct-browser-access",
                    value: "true".into(),
                    secret: false,
                },
                json_header,
            ],
        ),
    };

    Ok(HttpRequest {
        url,
        headers: headers
            .into_iter()
            .filter(|h| !api_key.is_empty() || !h.secret)
            .collect(),
        body: serde_json::to_vec(body).expect("serializing a serde_json::Value cannot fail"),
    })
}

/// Error text of a non-2xx response body (provider JSON `error.message` when present).
pub fn error_from_response(kind: ProviderKind, status: u16, body: &[u8]) -> LlmError {
    match parse_response(kind, status, body) {
        Err(e) => e,
        Ok(_) => LlmError::Parse("expected an error status"),
    }
}

pub fn parse_response(kind: ProviderKind, status: u16, body: &[u8]) -> Result<String, LlmError> {
    let json: Option<Value> = serde_json::from_slice(body).ok();

    if !(200..300).contains(&status) {
        let message = json
            .as_ref()
            .and_then(|v| v.pointer("/error/message"))
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or_else(|| String::from_utf8_lossy(body).chars().take(300).collect());
        return Err(LlmError::Api { status, message });
    }

    let json = json.ok_or(LlmError::Parse("response is not JSON"))?;
    use goose_provider_types::formats::{anthropic, google, openai, openai_responses};
    let msg = match kind {
        ProviderKind::OpenAi | ProviderKind::OpenRouter => openai::response_to_message(&json),
        ProviderKind::Anthropic => anthropic::response_to_message(&json),
        ProviderKind::Google => google::response_to_message(json),
        ProviderKind::Responses => serde_json::from_value(json)
            .map_err(anyhow::Error::from)
            .and_then(|r| openai_responses::responses_api_to_message(&r)),
        ProviderKind::ChatGptPlan => {
            return Err(LlmError::Parse("ChatGPT plan requires streaming"));
        }
    }
    .map_err(|_| LlmError::Parse("Goose response parsing failed"))?;
    let text = msg.as_concat_text();
    if text.is_empty() {
        Err(LlmError::Parse("no text content in response"))
    } else {
        Ok(text)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn old_provider_settings_default_reasoning_and_new_selection_roundtrips() {
        let mut cfg: ProviderConfig = serde_json::from_str(r#"{"kind":"chatgptplan","base_url":"https://api.openai.com/v1","model":"gpt-6.1-sol"}"#).unwrap();
        assert!(cfg.reasoning_effort.is_none());
        assert!(!cfg.extension_proxy);
        cfg.extension_proxy = true;
        cfg.reasoning_effort = Some("high".into());
        cfg.validate().unwrap();
        let restored: ProviderConfig =
            serde_json::from_str(&serde_json::to_string(&cfg).unwrap()).unwrap();
        assert_eq!(restored.reasoning_effort.as_deref(), Some("high"));
        assert!(restored.extension_proxy);
        for id in [
            "auto",
            "wasm-agent@local",
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        ] {
            validate_provider_secret(ProviderKind::ChatGptPlan, id).unwrap();
        }
        assert!(validate_provider_secret(ProviderKind::ChatGptPlan, "other@extension").is_err());
        cfg.reasoning_effort = Some("invalid".into());
        assert!(cfg.validate().is_err());
    }

    fn header<'a>(r: &'a HttpRequest, name: &str) -> Option<&'a str> {
        r.headers
            .iter()
            .find(|h| h.name == name)
            .map(|h| h.value.as_str())
    }
    fn body(r: &HttpRequest) -> Value {
        serde_json::from_slice(&r.body).unwrap()
    }

    #[test]
    fn openai_request_shape() {
        let mut cfg = ProviderConfig::new(ProviderKind::OpenAi, "some-model");
        cfg.system = Some("be brief".into());
        let r = build_request(&cfg, &[ChatMessage::user("hi")], "sk-abc").unwrap();

        assert_eq!(r.url, "https://api.openai.com/v1/chat/completions");
        assert_eq!(header(&r, "authorization"), Some("Bearer sk-abc"));
        assert_eq!(header(&r, "x-api-key"), None);
        let b = body(&r);
        assert_eq!(b["model"], "some-model");
        assert_eq!(
            b["messages"][0],
            json!({"role": "system", "content": "be brief"})
        );
        assert_eq!(b["messages"][1], json!({"role": "user", "content": "hi"}));
        assert_eq!(b["max_tokens"], 1024);
    }

    #[test]
    fn anthropic_request_shape_and_system_hoisting() {
        let mut cfg = ProviderConfig::new(ProviderKind::Anthropic, "some-model");
        cfg.system = Some("A".into());
        let history = [
            ChatMessage {
                role: Role::System,
                content: "B".into(),
            },
            ChatMessage::user("hi"),
            ChatMessage::assistant("hello"),
            ChatMessage::user("again"),
        ];
        let r = build_request(&cfg, &history, "sk-ant-xyz").unwrap();

        assert_eq!(r.url, "https://api.anthropic.com/v1/messages");
        assert_eq!(header(&r, "x-api-key"), Some("sk-ant-xyz"));
        assert_eq!(header(&r, "anthropic-version"), Some("2023-06-01"));
        assert_eq!(
            header(&r, "anthropic-dangerous-direct-browser-access"),
            Some("true")
        );
        assert_eq!(header(&r, "authorization"), None);
        let b = body(&r);
        assert_eq!(b["system"][0]["text"], "A\n\nB");
        assert_eq!(b["max_tokens"], 1024);
        let msgs = b["messages"].as_array().unwrap();
        assert_eq!(msgs.len(), 3);
        assert!(msgs.iter().all(|m| m["role"] != "system"));
    }

    #[test]
    fn anthropic_without_system_omits_field() {
        let cfg = ProviderConfig::new(ProviderKind::Anthropic, "m");
        let r = build_request(&cfg, &[ChatMessage::user("hi")], "k").unwrap();
        assert!(body(&r).get("system").is_none());
    }

    #[test]
    fn custom_base_url_trailing_slash_is_normalized() {
        let mut cfg = ProviderConfig::new(ProviderKind::OpenAi, "m");
        cfg.base_url = "https://proxy.example.com/openai/v1/".into();
        let r = build_request(&cfg, &[ChatMessage::user("x")], "k").unwrap();
        assert_eq!(
            r.url,
            "https://proxy.example.com/openai/v1/chat/completions"
        );
    }

    #[test]
    fn base_url_policy() {
        for ok in [
            "https://api.openai.com/v1",
            "http://localhost:11434/v1",
            "http://127.0.0.1:8000",
            "http://[::1]:8080/v1",
            "tail://nas.internal:8443/v1", // connection-proxy scheme
            "onion://example.onion/v1",
        ] {
            assert!(normalize_base_url(ok).is_ok(), "{ok}");
        }
        for bad in [
            "http://api.openai.com/v1",     // cleartext to remote host
            "http://localhost.evil.com/v1", // lookalike host
            "ftp://x",
            "file:///etc/passwd",
            "tail://user:pass@nas.internal/v1", // credentials in URL
            "tail:///v1",                       // missing host
            "api.openai.com",
            "https://",
            "https://api.openai.com@evil.com/", // userinfo trick
        ] {
            assert!(normalize_base_url(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn rejects_bad_inputs() {
        let cfg = ProviderConfig::new(ProviderKind::OpenAi, "m");
        let h = [ChatMessage::user("x")];
        assert_eq!(build_request(&cfg, &h, "").unwrap_err(), LlmError::BadKey);
        assert_eq!(
            build_request(&cfg, &h, "k\r\nx-evil: 1").unwrap_err(),
            LlmError::BadKey
        );
        assert_eq!(
            build_request(&cfg, &[], "k").unwrap_err(),
            LlmError::EmptyHistory
        );
        let blank = ProviderConfig::new(ProviderKind::OpenAi, "  ");
        assert_eq!(
            build_request(&blank, &h, "k").unwrap_err(),
            LlmError::EmptyModel
        );
    }

    #[test]
    fn parse_openai_success_and_error() {
        let ok = br#"{"choices":[{"message":{"role":"assistant","content":"pong"}}]}"#;
        assert_eq!(
            parse_response(ProviderKind::OpenAi, 200, ok).unwrap(),
            "pong"
        );

        let err = br#"{"error":{"message":"Incorrect API key","type":"invalid_request_error"}}"#;
        assert_eq!(
            parse_response(ProviderKind::OpenAi, 401, err).unwrap_err(),
            LlmError::Api {
                status: 401,
                message: "Incorrect API key".into()
            }
        );

        let null = br#"{"choices":[{"message":{"content":null}}]}"#;
        assert!(parse_response(ProviderKind::OpenAi, 200, null).is_err());
    }

    #[test]
    fn parse_anthropic_success_skips_non_text_blocks() {
        let ok = br#"{"content":[{"type":"thinking","thinking":"..."},{"type":"text","text":"po"},{"type":"text","text":"ng"}]}"#;
        assert_eq!(
            parse_response(ProviderKind::Anthropic, 200, ok).unwrap(),
            "po\nng"
        );

        let err = br#"{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}"#;
        assert_eq!(
            parse_response(ProviderKind::Anthropic, 401, err).unwrap_err(),
            LlmError::Api {
                status: 401,
                message: "invalid x-api-key".into()
            }
        );
    }

    #[test]
    fn non_json_error_body_is_truncated() {
        let long = "x".repeat(5000);
        match parse_response(ProviderKind::OpenAi, 502, long.as_bytes()).unwrap_err() {
            LlmError::Api {
                status: 502,
                message,
            } => assert_eq!(message.len(), 300),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn debug_redacts_secret_headers() {
        let cfg = ProviderConfig::new(ProviderKind::OpenAi, "m");
        let r = build_request(&cfg, &[ChatMessage::user("x")], "sk-super-secret").unwrap();
        let dbg = format!("{r:?}");
        assert!(!dbg.contains("sk-super-secret"));
        assert!(dbg.contains("<redacted>"));
    }

    #[test]
    fn config_roundtrips_through_json() {
        let cfg = ProviderConfig::new(ProviderKind::Anthropic, "m");
        let s = serde_json::to_string(&cfg).unwrap();
        let back: ProviderConfig = serde_json::from_str(&s).unwrap();
        assert_eq!(back.kind, ProviderKind::Anthropic);
        assert_eq!(back.max_tokens, 1024);
    }
}

#[cfg(test)]
mod raw_tests {
    use super::*;

    #[test]
    fn raw_request_keeps_the_callers_body_and_the_providers_headers() {
        let mut cfg = ProviderConfig::new(ProviderKind::Anthropic, "m");
        cfg.base_url = "https://x.example".into();
        let body = json!({"model": "m", "stream": true, "tools": [{"name": "t"}]});
        let req = build_raw_request(&cfg, &body, "k").unwrap();
        assert_eq!(req.url, "https://x.example/v1/messages");
        assert_eq!(serde_json::from_slice::<Value>(&req.body).unwrap(), body);
        assert!(
            req.headers
                .iter()
                .any(|h| h.name == "x-api-key" && h.secret)
        );
        assert!(build_raw_request(&cfg, &body, "bad key").is_err());
    }

    #[test]
    fn error_status_bodies_become_api_errors() {
        let e = error_from_response(
            ProviderKind::OpenAi,
            429,
            br#"{"error":{"message":"slow down"}}"#,
        );
        assert_eq!(
            e,
            LlmError::Api {
                status: 429,
                message: "slow down".into()
            }
        );
    }
}
