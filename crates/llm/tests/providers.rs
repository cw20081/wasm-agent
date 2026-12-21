use goose_provider_types::conversation::message::Message;
use llm::{ChatMessage, ProviderConfig, ProviderKind, catalog, wire};
use serde_json::json;

#[test]
fn nvidia_chat_and_models_use_the_api_root_with_saved_endpoint_urls() {
    let mut cfg = ProviderConfig::new(ProviderKind::OpenAi, "nvidia/nemotron-3-super-120b-a12b");
    for suffix in ["", "/v1/", "/v1/systemone", "/v1/chat/completions/"] {
        cfg.base_url = format!("https://integrate.api.nvidia.com{suffix}");
        let body = wire::request(&cfg, "instructions", &[Message::user().with_text("hello")], &[])
            .unwrap();
        let chat = llm::build_raw_request(&cfg, &body, "key").unwrap();
        assert_eq!(chat.url, "https://integrate.api.nvidia.com/v1/chat/completions");
        assert_eq!(body["model"], cfg.model);
        assert_eq!(body["messages"][0]["role"], "system");
        assert_eq!(body["stream"], true);
        assert_eq!(
            llm::models_request(&cfg, "key", None).unwrap().url,
            "https://integrate.api.nvidia.com/v1/models"
        );
        let probe = llm::build_request(&cfg, &[ChatMessage::user("hello")], "key").unwrap();
        assert_eq!(probe.url, chat.url);
        let body: serde_json::Value = serde_json::from_slice(&probe.body).unwrap();
        assert_eq!(body["stream"], false);
        assert!(body.get("stream_options").is_none());
    }
}

#[test]
fn new_engines_use_goose_formats_fixed_routes_and_header_only_secrets() {
    for (kind, model, suffix) in [
        (
            ProviderKind::Google,
            "gemini-2.5-flash",
            "/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
        ),
        (ProviderKind::Responses, "gpt-5", "/responses"),
        (
            ProviderKind::OpenRouter,
            "openai/gpt-5",
            "/chat/completions",
        ),
    ] {
        let cfg = ProviderConfig::new(kind, model);
        let body = wire::request(
            &cfg,
            "instructions",
            &[Message::user().with_text("hello")],
            &[],
        )
        .unwrap();
        let request = llm::build_raw_request(&cfg, &body, "SECRET-KEY").unwrap();
        assert!(request.url.ends_with(suffix), "{}", request.url);
        assert!(!request.url.contains("SECRET-KEY"));
        assert!(!String::from_utf8_lossy(&request.body).contains("SECRET-KEY"));
        assert!(!format!("{request:?}").contains("SECRET-KEY"));
        if kind == ProviderKind::Google {
            assert!(body["contents"].is_array());
            assert!(body.get("stream").is_none());
        }
        if kind == ProviderKind::Responses {
            assert!(body["input"].is_array());
            assert_eq!(body["store"], false);
        }
    }
    let mut cfg = ProviderConfig::new(ProviderKind::Google, "models/");
    assert!(cfg.validate().is_err());
    cfg.model = "gemini?key=evil".into();
    assert!(cfg.validate().is_err());
}

#[test]
fn native_nonstream_path_also_uses_goose_and_google_generate_content() {
    let cfg = ProviderConfig::new(ProviderKind::Google, "gemini-2.5-flash");
    let req = llm::build_request(&cfg, &[ChatMessage::user("hi")], "key").unwrap();
    assert!(req.url.ends_with(":generateContent"));
    let response = json!({"candidates":[{"content":{"role":"model","parts":[{"text":"hello"}]},"finishReason":"STOP"}]});
    assert_eq!(
        llm::parse_response(cfg.kind, 200, &serde_json::to_vec(&response).unwrap()).unwrap(),
        "hello"
    );
}

#[test]
fn reasoning_cache_and_thinking_budget_map_to_goose_without_secret_settings() {
    let messages = [Message::user().with_text("hello")];
    let mut cfg = ProviderConfig::new(ProviderKind::Responses, "gpt-5");
    cfg.reasoning_effort = Some("high".into());
    let p = wire::request(&cfg, "system", &messages, &[]).unwrap();
    assert_eq!(p["reasoning"]["effort"], "high");
    let mut cfg = ProviderConfig::new(ProviderKind::Google, "gemini-2.5-flash");
    cfg.max_tokens = 8192;
    cfg.thinking_budget = Some(2048);
    let p = wire::request(&cfg, "system", &messages, &[]).unwrap();
    assert_eq!(
        p["generationConfig"]["thinkingConfig"]["thinkingBudget"],
        2048
    );
    let mut cfg = ProviderConfig::new(ProviderKind::Anthropic, "claude-sonnet-4-5");
    cfg.max_tokens = 8192;
    cfg.thinking_budget = Some(2048);
    cfg.disable_prompt_cache = true;
    let p = wire::request(&cfg, "system", &messages, &[]).unwrap();
    assert_eq!(p["thinking"]["budget_tokens"], 2048);
    assert!(!p.to_string().contains("cache_control"));
    cfg.disable_prompt_cache = false;
    assert!(
        wire::request(&cfg, "system", &messages, &[])
            .unwrap()
            .to_string()
            .contains("cache_control")
    );
    cfg.thinking_budget = Some(8192);
    assert!(cfg.validate().is_err());
}

#[test]
fn bundled_declarative_catalog_normalizes_endpoints_and_uses_real_limits() {
    let providers = catalog::providers();
    let groq = providers.iter().find(|p| p.id == "groq").unwrap();
    assert_eq!(groq.config.base_url, "https://api.groq.com/openai/v1");
    let cfg = &groq.config;
    assert!(catalog::info_for_config(cfg).context_limit.is_some());
    assert!(wire::model_config(cfg).context_limit.unwrap() > 0);
    let cfg = ProviderConfig::new(ProviderKind::OpenAi, "not-a-real-model-unknown");
    assert!(catalog::info_for_config(&cfg).context_limit.is_none());
    for p in &providers {
        if !p.config.model.is_empty() {
            assert!(p.config.validate().is_ok(), "{}", p.id);
        }
    }
    let local = providers.iter().find(|p| p.id == "lmstudio").unwrap();
    assert!(!local.config.requires_auth);
    let mut local_config = local.config.clone();
    local_config.model = "local-model".into();
    let req = llm::build_request(&local_config, &[ChatMessage::user("hi")], "").unwrap();
    assert!(!req.headers.iter().any(|h| h.name == "authorization"));
}

#[test]
fn paginated_catalogs_keep_real_limits_and_encode_cursors_on_fixed_endpoints() {
    let body = serde_json::to_vec(&json!({"models":[{"name":"models/gemini-test","supportedGenerationMethods":["generateContent"],"inputTokenLimit":123,"outputTokenLimit":45},{"name":"models/embed","supportedGenerationMethods":["embedContent"]}],"nextPageToken":"cursor&key=evil"})).unwrap();
    let (models, next) = catalog::parse_models(ProviderKind::Google, &body).unwrap();
    assert_eq!(models.len(), 1);
    assert_eq!(models[0].name, "gemini-test");
    assert_eq!(models[0].context_limit, Some(123));
    let cfg = ProviderConfig::new(ProviderKind::Google, "gemini-test");
    let req = llm::models_request(&cfg, "SECRET", next.as_deref()).unwrap();
    assert!(req.url.ends_with("?pageToken=cursor%26key%3Devil"));
    let (_, next) = catalog::parse_models(
        ProviderKind::Anthropic,
        br#"{"data":[{"id":"claude-test"}],"has_more":true,"last_id":"page2"}"#,
    )
    .unwrap();
    assert_eq!(next.as_deref(), Some("page2"));
    assert!(catalog::parse_models(ProviderKind::OpenAi, b"{}").is_err());
}
