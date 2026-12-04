//! Bundled Goose declarative definitions, plus engines implemented outside that directory.
use crate::{ProviderConfig, ProviderKind};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ModelInfo {
    pub name: String,
    pub context_limit: Option<usize>,
    pub max_tokens: Option<u32>,
}
#[derive(Clone, Debug)]
pub struct ProviderEntry {
    pub id: String,
    pub name: String,
    pub config: ProviderConfig,
    pub models: Vec<ModelInfo>,
}

pub fn providers() -> Vec<ProviderEntry> {
    entries().to_vec()
}

fn entries() -> &'static [ProviderEntry] {
    static CATALOG: std::sync::OnceLock<Vec<ProviderEntry>> = std::sync::OnceLock::new();
    CATALOG.get_or_init(build_providers)
}

fn build_providers() -> Vec<ProviderEntry> {
    let mut entries = Vec::new();
    for (id, kind) in [
        ("openai", ProviderKind::OpenAi),
        ("responses", ProviderKind::Responses),
        ("anthropic", ProviderKind::Anthropic),
        ("google", ProviderKind::Google),
        ("openrouter", ProviderKind::OpenRouter),
        ("chatgpt-plan", ProviderKind::ChatGptPlan),
    ] {
        let models = goose_provider_types::canonical::recommended_models_from_registry(
            super::wire::provider_name(kind),
        )
        .into_iter()
        .map(|name| model_info(kind, &name))
        .collect::<Vec<_>>();
        let model = if kind == ProviderKind::ChatGptPlan {
            "auto"
        } else {
            models.first().map(|m| m.name.as_str()).unwrap_or("")
        };
        entries.push(ProviderEntry {
            id: id.into(),
            name: kind.label().into(),
            config: ProviderConfig::new(kind, model),
            models,
        });
    }
    let sources: &[&str] = include!(concat!(env!("OUT_DIR"), "/catalog.rs"));
    for source in sources {
        let value: serde_json::Value =
            serde_json::from_str(source).expect("bundled definition JSON");
        let kind = match value["engine"].as_str() {
            Some("openai") => ProviderKind::OpenAi,
            Some("anthropic") => ProviderKind::Anthropic,
            _ => continue,
        };
        let Some(url) = value["base_url"].as_str() else {
            continue;
        };
        let mut url = url.to_owned();
        if let Some(vars) = value["env_vars"].as_array() {
            for var in vars {
                if var["secret"] == true {
                    continue;
                }
                if let (Some(name), Some(default)) = (var["name"].as_str(), var["default"].as_str())
                {
                    url = url.replace(&format!("${{{name}}}"), default);
                }
            }
        }
        if url.contains("${") {
            continue;
        }
        let base = url
            .trim_end_matches("/chat/completions")
            .trim_end_matches("/v1/messages");
        let models: Vec<ModelInfo> =
            serde_json::from_value(value["models"].clone()).unwrap_or_default();
        let mut config =
            ProviderConfig::new(kind, models.first().map(|m| m.name.as_str()).unwrap_or(""));
        config.base_url = base.into();
        config.requires_auth = value["requires_auth"].as_bool().unwrap_or(true);
        config.preserve_thinking = value["preserves_thinking"].as_bool().unwrap_or(false);
        // A dynamic-model entry is a template: the user must fill its model before saving.
        if crate::normalize_base_url(&config.base_url).is_err()
            || (!config.model.is_empty() && config.validate().is_err())
        {
            continue;
        }
        entries.push(ProviderEntry {
            id: value["name"].as_str().unwrap_or("").into(),
            name: value["display_name"].as_str().unwrap_or("").into(),
            config,
            models,
        });
    }
    entries
}

pub fn model_info(kind: ProviderKind, name: &str) -> ModelInfo {
    let canonical = goose_provider_types::canonical::maybe_get_canonical_model(
        super::wire::provider_name(kind),
        name,
    );
    ModelInfo {
        name: name.into(),
        context_limit: canonical.as_ref().map(|m| m.limit.context),
        max_tokens: canonical
            .and_then(|m| m.limit.output)
            .and_then(|n| u32::try_from(n).ok()),
    }
}

pub fn info_for_config(cfg: &ProviderConfig) -> ModelInfo {
    let mut info = model_info(cfg.kind, &cfg.model);
    info.context_limit = cfg.context_limit.or(info.context_limit);
    if info.context_limit.is_some() {
        return info;
    }
    entries()
        .iter()
        .filter(|p| p.config.kind == cfg.kind && p.config.base_url == cfg.base_url)
        .flat_map(|p| &p.models)
        .find(|m| m.name == cfg.model)
        .cloned()
        .unwrap_or(info)
}

pub fn parse_models(
    kind: ProviderKind,
    body: &[u8],
) -> Result<(Vec<ModelInfo>, Option<String>), crate::LlmError> {
    let value: serde_json::Value = serde_json::from_slice(body)
        .map_err(|_| crate::LlmError::Parse("model catalog is not JSON"))?;
    let field = if kind == ProviderKind::Google {
        "models"
    } else {
        "data"
    };
    let items = value[field]
        .as_array()
        .ok_or(crate::LlmError::Parse("invalid model catalog"))?;
    let mut models = Vec::new();
    for item in items {
        if kind == ProviderKind::Google
            && !item["supportedGenerationMethods"]
                .as_array()
                .is_some_and(|a| a.iter().any(|m| m == "generateContent"))
        {
            continue;
        }
        let Some(name) = item[if kind == ProviderKind::Google {
            "name"
        } else {
            "id"
        }]
        .as_str() else {
            continue;
        };
        let name = name.strip_prefix("models/").unwrap_or(name);
        let mut info = model_info(kind, name);
        info.context_limit = item[if kind == ProviderKind::Google {
            "inputTokenLimit"
        } else {
            "context_length"
        }]
        .as_u64()
        .and_then(|n| usize::try_from(n).ok())
        .or(info.context_limit);
        info.max_tokens = item["outputTokenLimit"]
            .as_u64()
            .and_then(|n| u32::try_from(n).ok())
            .or(info.max_tokens);
        models.push(info);
    }
    models.sort_by(|a, b| a.name.cmp(&b.name));
    models.dedup_by(|a, b| a.name == b.name);
    let next = value["nextPageToken"]
        .as_str()
        .map(str::to_owned)
        .or_else(|| {
            if value["has_more"] == true {
                value["last_id"].as_str().map(str::to_owned)
            } else {
                None
            }
        });
    Ok((models, next))
}
