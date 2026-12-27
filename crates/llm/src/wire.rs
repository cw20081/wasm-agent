//! The single request-format adapter. All conversation/tool serialization is Goose's.
use crate::{ProviderConfig, ProviderKind};
use goose_provider_types::{
    conversation::message::Message,
    formats::{
        anthropic::{self, AnthropicFormatOptions},
        google,
        openai::{self, OpenAiFormatOptions},
        openai_responses,
    },
    images::ImageFormat,
    model::ModelConfig,
};
use rmcp::model::Tool;
use serde_json::{Value, json};

pub fn provider_name(kind: ProviderKind) -> &'static str {
    match kind {
        ProviderKind::OpenAi | ProviderKind::Responses | ProviderKind::ChatGptPlan => "openai",
        ProviderKind::Anthropic => "anthropic",
        ProviderKind::Google => "google",
        ProviderKind::OpenRouter => "openrouter",
    }
}

pub fn model_config(cfg: &ProviderConfig) -> ModelConfig {
    let mut model = ModelConfig::new(&cfg.model).with_canonical_limits(provider_name(cfg.kind));
    let info = crate::catalog::info_for_config(cfg);
    let resolver =
        goose_provider_types::context_limit::ContextLimitResolver::new(provider_name(cfg.kind));
    model.context_limit = Some(resolver.resolve_local(&cfg.model, info.context_limit));
    model.max_tokens = Some(cfg.max_tokens as i32);
    model.temperature = cfg.temperature;
    // Preserve the proven plan route: its output limit is managed by the subscription service.
    if cfg.kind == ProviderKind::ChatGptPlan {
        model.max_tokens = None;
    }
    if cfg.kind == ProviderKind::Anthropic {
        model.request_params.get_or_insert_default().insert(
            "disable_prompt_cache".into(),
            json!(cfg.disable_prompt_cache),
        );
    }
    if let Some(effort) = &cfg.reasoning_effort {
        let thinking = match effort.as_str() {
            "none" => "off",
            "minimal" => "low",
            "xhigh" => "max",
            other => other,
        };
        model
            .request_params
            .get_or_insert_default()
            .insert("thinking_effort".into(), json!(thinking));
        model.reasoning = Some(effort != "none");
    }
    model
}

pub fn request(
    cfg: &ProviderConfig,
    system: &str,
    messages: &[Message],
    tools: &[Tool],
) -> anyhow::Result<Value> {
    cfg.validate()?;
    let mut model = model_config(cfg);
    let mut p = match cfg.kind {
        ProviderKind::ChatGptPlan | ProviderKind::Responses => {
            let mut p = openai_responses::create_responses_request(&model, "", messages, tools)?;
            p["instructions"] = system.into();
            p["store"] = false.into();
            if let Some(effort) = &cfg.reasoning_effort {
                p["reasoning"] = json!({"effort":effort});
            }
            p
        }
        ProviderKind::Google => google::create_request_with_thinking_budget(
            &model,
            system,
            messages,
            tools,
            cfg.thinking_budget.map(|b| b as i32),
        )?,
        ProviderKind::Anthropic => {
            if let Some(budget) = cfg.thinking_budget {
                model
                    .request_params
                    .get_or_insert_default()
                    .insert("budget_tokens".into(), json!(budget));
            }
            let mut options = AnthropicFormatOptions::native();
            options.prompt_cache_disabled = cfg.disable_prompt_cache;
            anthropic::create_request("anthropic", &model, system, messages, tools, options)?
        }
        ProviderKind::OpenAi | ProviderKind::OpenRouter => {
            let mut p = openai::create_request_with_options(
                &model,
                system,
                messages,
                tools,
                &ImageFormat::OpenAi,
                true,
                OpenAiFormatOptions {
                    preserve_thinking_context: cfg.preserve_thinking,
                    supports_vision: model.supports_vision.unwrap_or_default(),
                    ..Default::default()
                },
            )?;
            // Groq model templates commonly require alternating user/assistant messages.
            // Goose stores turn context separately, including in already saved sessions.
            let groq = url::Url::parse(&cfg.base_url)
                .ok()
                .and_then(|url| url.host_str().map(str::to_owned))
                .is_some_and(|host| host.eq_ignore_ascii_case("api.groq.com"));
            if groq {
                if let Some(messages) = p["messages"].as_array_mut() {
                    for message in messages.iter_mut() {
                        if message["role"] == "developer" {
                            message["role"] = json!("system");
                        }
                    }
                    let mut index = 1;
                    while index < messages.len() {
                        if messages[index - 1]["role"] == "user"
                            && messages[index]["role"] == "user"
                        {
                            let previous = messages[index - 1]["content"].clone();
                            let current = messages[index]["content"].clone();
                            let merged = match (previous, current) {
                                (Value::String(a), Value::String(b)) => {
                                    Some(json!(format!("{a}\n{b}")))
                                }
                                (Value::Array(mut a), Value::Array(b)) => {
                                    a.extend(b);
                                    Some(json!(a))
                                }
                                (Value::String(a), Value::Array(b)) => {
                                    let mut parts = vec![json!({"type":"text","text":a})];
                                    parts.extend(b);
                                    Some(json!(parts))
                                }
                                (Value::Array(mut a), Value::String(b)) => {
                                    a.push(json!({"type":"text","text":b}));
                                    Some(json!(a))
                                }
                                _ => None,
                            };
                            if let Some(content) = merged {
                                messages[index - 1]["content"] = content;
                                messages.remove(index);
                                continue;
                            }
                        }
                        index += 1;
                    }
                }
            }
            if let Some(effort) = &cfg.reasoning_effort {
                if cfg.kind == ProviderKind::OpenRouter {
                    p["reasoning"] = json!({"effort":effort});
                    p.as_object_mut().unwrap().remove("reasoning_effort");
                } else {
                    p["reasoning_effort"] = effort.as_str().into();
                }
            }
            if cfg.kind == ProviderKind::OpenRouter {
                crate::openrouter_format::apply_reasoning_config(&mut p, &model);
                crate::openrouter_format::add_reasoning_details_to_request(&mut p, messages);
                use goose_provider_types::cache_semantics::{
                    CacheSemantics, apply_chat_payload_breakpoints,
                };
                if !cfg.disable_prompt_cache
                    && matches!(
                        CacheSemantics::for_model("openrouter", &cfg.model),
                        CacheSemantics::ExplicitBreakpoints { .. }
                    )
                {
                    apply_chat_payload_breakpoints(&mut p);
                }
            }
            p
        }
    };
    if cfg.kind != ProviderKind::Google {
        p["stream"] = true.into();
    }
    if let Some(temperature) = cfg.temperature {
        if cfg.kind == ProviderKind::Google {
            p["generationConfig"]["temperature"] = json!(temperature);
        } else if p.get("temperature").is_none() {
            p["temperature"] = json!(temperature);
        }
    }
    Ok(p)
}

#[cfg(test)]
mod groq_tests {
    use super::*;

    #[test]
    fn groq_merges_saved_turn_context_without_losing_it() {
        let mut cfg = ProviderConfig::new(ProviderKind::OpenAi, "llama-3.3-70b-versatile");
        cfg.base_url = "https://api.groq.com/openai/v1".into();
        let messages = vec![
            Message::user().with_text("Question"),
            Message::user().with_text("<turn-context>time</turn-context>"),
            Message::assistant().with_text("Answer"),
            Message::user().with_text("Next"),
            Message::user().with_text("<turn-context>later</turn-context>"),
        ];
        let payload = request(&cfg, "instructions", &messages, &[]).unwrap();
        let items = payload["messages"].as_array().unwrap();
        assert_eq!(
            items
                .iter()
                .map(|m| m["role"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["system", "user", "assistant", "user"]
        );
        assert!(
            items[1]["content"]
                .as_str()
                .unwrap()
                .contains("<turn-context>time</turn-context>")
        );
        assert!(
            items[3]["content"]
                .as_str()
                .unwrap()
                .contains("<turn-context>later</turn-context>")
        );
    }
}
