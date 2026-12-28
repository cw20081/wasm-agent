//! Task-type model routing across saved provider profiles.
//!
//! The user assigns a saved profile + model per task category (high-end,
//! low-end, text-only, media attachments) plus an optional fallback.
//! Resolution never changes the active profile or the persisted default:
//! it returns the public config for one turn, and the stream opener uses
//! that profile's own credentials. A recipe's `settings.goose_provider`
//! is matched by profile name first, then provider kind; no match or an
//! ambiguous match fails closed instead of silently using the active
//! provider (the conversation would go to a different vendor).
use serde_json::{Value, json};
use zeroize::Zeroizing;
use crate::{Broker, BrokerError, STORAGE_KEY, profiles, storage};

const LABEL: &str = "model_routes";
pub const CATEGORIES: [&str; 4] = ["high", "low", "text", "media"];

#[derive(Clone, Default, serde::Serialize, serde::Deserialize)]
struct Choice {
    #[serde(default)]
    profile: String,
    #[serde(default)]
    model: String,
}

#[derive(Clone, Default, serde::Serialize, serde::Deserialize)]
struct Settings {
    #[serde(default)]
    enabled: bool,
    #[serde(default)]
    routes: std::collections::BTreeMap<String, Choice>,
    #[serde(default)]
    fallback: Option<Choice>,
}

fn invalid() -> BrokerError {
    BrokerError::Agent("ui.routes.invalid".into())
}

fn kind_name(kind: llm::ProviderKind) -> &'static str {
    match kind {
        llm::ProviderKind::OpenAi => "openai",
        llm::ProviderKind::Anthropic => "anthropic",
        llm::ProviderKind::ChatGptPlan => "chatgpt-plan",
        llm::ProviderKind::Google => "google",
        llm::ProviderKind::OpenRouter => "openrouter",
        llm::ProviderKind::Responses => "openai-responses",
    }
}

/// Match a recipe provider string against saved profiles: exact profile
/// name wins; otherwise provider kind (goose names: anthropic, openai,
/// google/gemini, openrouter). Returns profile ids.
fn match_provider(
    provider: &str,
    entries: &[(String, String, llm::ProviderKind)],
) -> Vec<String> {
    let wanted = provider.trim().to_ascii_lowercase();
    let by_name: Vec<String> = entries
        .iter()
        .filter(|(_, name, _)| name.trim().eq_ignore_ascii_case(&wanted))
        .map(|(id, _, _)| id.clone())
        .collect();
    if !by_name.is_empty() {
        return by_name;
    }
    let kind_alias = match wanted.as_str() {
        "gemini" => "google",
        "chatgpt" | "chatgpt_plan" => "chatgpt-plan",
        other => other,
    };
    entries
        .iter()
        .filter(|(_, _, kind)| kind_name(*kind) == kind_alias)
        .map(|(id, _, _)| id.clone())
        .collect()
}

impl Broker {
    pub(crate) fn routes_enabled(&self) -> Result<bool, BrokerError> {
        Ok(self.route_settings()?.is_some_and(|settings| settings.enabled))
    }

    fn route_settings(&self) -> Result<Option<Settings>, BrokerError> {
        let (file, _) = self.profile_file()?;
        let Some(blob) = file.blobs.get(LABEL) else {
            return Ok(None);
        };
        let bytes = self.vault.open(LABEL, blob)?;
        Ok(serde_json::from_slice(&bytes).ok())
    }

    fn profile_entries(
        &self,
    ) -> Result<Vec<(String, String, llm::ProviderKind, String)>, BrokerError> {
        let (file, catalog) = self.profile_file()?;
        catalog
            .entries
            .iter()
            .map(|entry| {
                let cfg = self.read_provider_config(&file, &entry.id)?;
                Ok((entry.id.clone(), entry.name.clone(), cfg.kind, cfg.model))
            })
            .collect()
    }

    pub fn configure_model_routes(&self, params: &Value) -> Result<Value, BrokerError> {
        let (mut file, catalog) = self.profile_file()?;
        if params["action"] == "get" {
            let settings = self.route_settings()?.unwrap_or_default();
            let entries = self
                .profile_entries()?
                .into_iter()
                .map(|(id, name, kind, model)| {
                    json!({"id": id, "name": name, "kind": kind_name(kind), "model": model})
                })
                .collect::<Vec<_>>();
            let routes: serde_json::Map<String, Value> = CATEGORIES
                .iter()
                .map(|category| {
                    let choice = settings.routes.get(*category);
                    (
                        category.to_string(),
                        json!({
                            "profile": choice.map(|c| c.profile.as_str()).unwrap_or_default(),
                            "model": choice.map(|c| c.model.as_str()).unwrap_or_default(),
                        }),
                    )
                })
                .collect();
            return Ok(json!({
                "enabled": settings.enabled,
                "routes": routes,
                "fallback": settings.fallback.as_ref().map(|c| json!({"profile": c.profile, "model": c.model})),
                "profiles": entries,
                "active": catalog.active,
            }));
        }
        if params["action"] != "save" {
            return Err(invalid());
        }
        let enabled = params["enabled"].as_bool().ok_or_else(invalid)?;
        let parse_choice = |value: &Value| -> Result<Option<Choice>, BrokerError> {
            let profile = value["profile"].as_str().unwrap_or_default().trim();
            if profile.is_empty() {
                return Ok(None);
            }
            if !catalog.entries.iter().any(|p| p.id == profile) {
                return Err(invalid());
            }
            let model = value["model"].as_str().unwrap_or_default().trim();
            if model.len() > 256 || model.chars().any(char::is_control) {
                return Err(invalid());
            }
            Ok(Some(Choice {
                profile: profile.into(),
                model: model.into(),
            }))
        };
        let mut routes = std::collections::BTreeMap::new();
        for category in CATEGORIES {
            if let Some(choice) = parse_choice(&params["routes"][category])? {
                routes.insert(category.to_string(), choice);
            }
        }
        let fallback = parse_choice(&params["fallback"])?;
        let settings = Settings {
            enabled,
            routes,
            fallback,
        };
        let bytes = Zeroizing::new(serde_json::to_vec(&settings)?);
        file.blobs
            .insert(LABEL.into(), self.vault.seal(LABEL, &bytes)?);
        storage::set(STORAGE_KEY, &file.to_json()?)?;
        self.configure_model_routes(&json!({"action": "get"}))
    }

    /// Resolve one turn's model. Params: `category` (high/low/text/media),
    /// optional recipe `provider`/`model` (wins over the category route),
    /// optional `fallback: true` to resolve the fallback choice instead.
    /// Returns null when nothing applies (caller keeps the active
    /// provider); errors are message IDs the UI localizes, with the
    /// provider name appended after `|` for interpolation.
    pub fn resolve_model_route(&self, params: &Value) -> Result<Value, BrokerError> {
        let entries = self.profile_entries()?;
        let triples: Vec<(String, String, llm::ProviderKind)> = entries
            .iter()
            .map(|(id, name, kind, _)| (id.clone(), name.clone(), *kind))
            .collect();
        let recipe_provider = params["provider"].as_str().map(str::trim).filter(|s| !s.is_empty());
        let recipe_model = params["model"].as_str().map(str::trim).filter(|s| !s.is_empty());
        let (profile_id, model, source) = if let Some(provider) = recipe_provider {
            let matches = match_provider(provider, &triples);
            match matches.len() {
                0 => {
                    return Err(BrokerError::Agent(format!(
                        "ui.routes.recipe_provider_missing|{provider}"
                    )))
                }
                1 => (matches[0].clone(), recipe_model.map(str::to_owned), "recipe"),
                _ => {
                    let names = matches
                        .iter()
                        .filter_map(|id| entries.iter().find(|e| &e.0 == id).map(|e| e.1.clone()))
                        .collect::<Vec<_>>()
                        .join(", ");
                    return Err(BrokerError::Agent(format!(
                        "ui.routes.recipe_provider_ambiguous|{provider}|{names}"
                    )));
                }
            }
        } else if recipe_model.is_some() {
            // Model-only recipe setting: same provider, different model.
            let active = self.profile_file()?.1.active;
            (active, recipe_model.map(str::to_owned), "recipe")
        } else {
            let Some(settings) = self.route_settings()?.filter(|s| s.enabled) else {
                return Ok(Value::Null);
            };
            let choice = if params["fallback"].as_bool() == Some(true) {
                settings.fallback.clone()
            } else {
                params["category"]
                    .as_str()
                    .and_then(|category| settings.routes.get(category).cloned())
            };
            let Some(choice) = choice else {
                return Ok(Value::Null);
            };
            (
                choice.profile,
                (!choice.model.is_empty()).then_some(choice.model),
                if params["fallback"].as_bool() == Some(true) {
                    "fallback"
                } else {
                    "route"
                },
            )
        };
        let Some((_, name, _, _)) = entries.iter().find(|e| e.0 == profile_id) else {
            return Err(BrokerError::Agent("ui.routes.profile_missing".into()));
        };
        let mut cfg = self.provider_config(&profile_id)?;
        if cfg.decision_api.is_some() {
            return Err(BrokerError::Agent(
                "ui.system_one.decision_as_chat".into(),
            ));
        }
        if cfg.kind == llm::ProviderKind::ChatGptPlan && profile_id != self.profile_id {
            return Err(BrokerError::Agent("ui.routes.plan_not_active".into()));
        }
        if let Some(model) = model {
            if cfg.model != model {
                cfg.context_limit = None;
            }
            cfg.model = model;
        }
        cfg.validate()?;
        if source == "fallback"
            && params["failedModel"].as_str() == Some(cfg.model.as_str())
            && params["failedProfile"].as_str().unwrap_or(&self.profile_id) == profile_id
        {
            return Ok(Value::Null);
        }
        Ok(json!({
            "profileId": profile_id,
            "profileName": name,
            "config": cfg,
            "source": source,
        }))
    }

    /// Open a chat stream with a specific saved profile's endpoint and
    /// credentials. The body was built for that profile's wire format.
    pub async fn open_stream_for_profile(
        &self,
        body: &Value,
        profile_id: Option<&str>,
        model: Option<&str>,
    ) -> Result<crate::ByteStream, BrokerError> {
        let Some(profile_id) = profile_id.filter(|id| *id != self.profile_id) else {
            return self.open_stream_for_model(body, model).await;
        };
        let (file, catalog) = self.profile_file()?;
        if !catalog.entries.iter().any(|p| p.id == profile_id) {
            return Err(BrokerError::Agent("ui.routes.profile_missing".into()));
        }
        let mut cfg = self.read_provider_config(&file, profile_id)?;
        if cfg.decision_api.is_some() {
            return Err(BrokerError::Agent(
                "ui.system_one.decision_as_chat".into(),
            ));
        }
        if cfg.kind == llm::ProviderKind::ChatGptPlan {
            return Err(BrokerError::Agent("ui.routes.plan_not_active".into()));
        }
        if let Some(model) = model {
            if cfg.model != model {
                cfg.context_limit = None;
            }
            cfg.model = model.into();
        }
        cfg.validate()?;
        let key = profiles::secret_key(profile_id);
        let secret = self.vault.open(
            &key,
            file.blobs
                .get(&key)
                .ok_or(BrokerError::Corrupt("profile key"))?,
        )?;
        let secret = std::str::from_utf8(&secret)
            .map_err(|_| BrokerError::Corrupt("profile key encoding"))?;
        crate::network::retry_before_headers(
            || self.open_stream_with_config(body, &cfg, secret),
            |_| {},
            crate::network::sleep,
        )
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entries() -> Vec<(String, String, llm::ProviderKind)> {
        vec![
            ("a".into(), "Work Claude".into(), llm::ProviderKind::Anthropic),
            ("b".into(), "Cheap".into(), llm::ProviderKind::OpenAi),
            ("c".into(), "Other".into(), llm::ProviderKind::OpenAi),
        ]
    }

    #[test]
    fn recipe_provider_matches_name_then_kind_and_ambiguity_is_visible() {
        assert_eq!(match_provider("work claude", &entries()), ["a"]);
        assert_eq!(match_provider("anthropic", &entries()), ["a"]);
        // Two OpenAI profiles: ambiguous, caller must fail closed.
        assert_eq!(match_provider("openai", &entries()).len(), 2);
        assert!(match_provider("google", &entries()).is_empty());
        assert_eq!(match_provider("gemini", &entries()).len(), 0);
    }
}
