//! System 1 selects an encrypted provider profile independently of System 2.
use serde_json::{Value, json};
use zeroize::Zeroizing;
use crate::{Broker, BrokerError, ProviderConfig, STORAGE_KEY, profiles, storage};

const LABEL: &str = "system_one";

trait DecisionFactory: Sync {
    fn endpoint(&self, cfg: &ProviderConfig, url: &url::Url) -> Result<(String, String), BrokerError>;
}

struct DefaultFactory;
struct NvidiaFactory;
struct CloudflareFactory;
static DEFAULT_FACTORY: DefaultFactory = DefaultFactory;
static NVIDIA_FACTORY: NvidiaFactory = NvidiaFactory;
static CLOUDFLARE_FACTORY: CloudflareFactory = CloudflareFactory;

// Explicit profile selection takes precedence; host matching preserves existing profiles.
const FACTORIES: &[(&str, &str, &dyn DecisionFactory)] = &[
    ("cloudflare", "api.cloudflare.com", &CLOUDFLARE_FACTORY),
    ("nvidia", "integrate.api.nvidia.com", &NVIDIA_FACTORY),
];

fn invalid_url() -> BrokerError { BrokerError::Agent("ui.system_one.invalid_url".into()) }

impl DecisionFactory for DefaultFactory {
    fn endpoint(&self, cfg: &ProviderConfig, url: &url::Url) -> Result<(String, String), BrokerError> {
        Ok((url.as_str().trim_end_matches('/').to_owned(), cfg.model.clone()))
    }
}

impl DecisionFactory for NvidiaFactory {
    fn endpoint(&self, cfg: &ProviderConfig, url: &url::Url) -> Result<(String, String), BrokerError> {
        let mut endpoint = url.clone();
        if endpoint.path().trim_end_matches('/') == "/v1" {
            endpoint.set_path("/v1/systemone");
        }
        Ok((endpoint.as_str().trim_end_matches('/').to_owned(), cfg.model.clone()))
    }
}

impl DecisionFactory for CloudflareFactory {
    fn endpoint(&self, cfg: &ProviderConfig, url: &url::Url) -> Result<(String, String), BrokerError> {
        if url.host_str() != Some("api.cloudflare.com") || !url.path().starts_with("/client/v4/accounts/") {
            return Err(invalid_url());
        }
        let path = url.path().trim_end_matches('/');
        let root = path.strip_suffix("/ai/v1").or_else(|| path.strip_suffix("/ai/run"))
            .or_else(|| path.split_once("/ai/run/").map(|(root, _)| root)).ok_or_else(invalid_url)?;
        let model = cfg.model.trim();
        let model_path = if model.contains('/') { model.to_owned() } else { format!("@cf/cloudflare/{model}") };
        let mut endpoint = url.clone();
        endpoint.set_path(&format!("{root}/ai/run/{model_path}"));
        Ok((endpoint.to_string(), model.rsplit('/').next().unwrap_or(model).to_owned()))
    }
}

fn decision_endpoint(cfg: &ProviderConfig) -> Result<(String, String), BrokerError> {
    let base = llm::normalize_base_url(&cfg.base_url)?;
    let url = url::Url::parse(&base).map_err(|_| invalid_url())?;
    let factory = if let Some(kind) = cfg.decision_api.as_deref() {
        FACTORIES.iter().find(|(name, _, _)| *name == kind).map(|(_, _, factory)| *factory).ok_or_else(invalid_url)?
    } else {
        FACTORIES.iter().find(|(_, host, _)| url.host_str() == Some(*host)).map(|(_, _, factory)| *factory).unwrap_or(&DEFAULT_FACTORY)
    };
    factory.endpoint(cfg, &url)
}

fn decision_payload(cfg: &ProviderConfig, body: &Value) -> Result<(String, Value), BrokerError> {
    let (url, model) = decision_endpoint(cfg)?;
    if !body.get("state").is_some_and(|v| !v.is_null())
        || !body.get("questions").is_some_and(Value::is_object) {
        return Err(BrokerError::Agent("ui.system_one.invalid_request".into()));
    }
    let mut payload = body.clone();
    payload["model"] = json!(model);
    Ok((url, payload))
}

/// Classify provider failures into plain-language causes. A hosted function
/// reported DEGRADED (e.g. NVIDIA NIM preview) cannot be invoked at all:
/// the request shape is fine, the provider side is down for that model.
fn provider_error_key(status: Option<u16>, detail: &str) -> Option<&'static str> {
    let detail = detail.to_ascii_lowercase();
    if detail.contains("degraded") && detail.contains("cannot be invoked") {
        return Some("ui.system_one.provider_degraded");
    }
    match status {
        Some(401 | 403) => Some("ui.system_one.provider_auth"),
        Some(404) => Some("ui.system_one.provider_model_unavailable"),
        Some(429) | Some(500..=599) => Some("ui.system_one.provider_unavailable"),
        _ => None,
    }
}

fn compatibility_test_body() -> Value {
    json!({"state":"The parcel is blue, and the fruit is a banana.","questions":{
        "color":{"type":"choice","instructions":"What color is the parcel?","criteria":{"blue":"The parcel is blue","red":"The parcel is red"}},
        "fruit":{"type":"choice","instructions":"What fruit is mentioned?","criteria":{"apple":"The fruit is an apple","banana":"The fruit is a banana"}}
    }})
}

#[derive(serde::Serialize, serde::Deserialize)]
struct Settings {
    enabled: bool,
    profile: String,
    #[serde(default)]
    model: String,
}

// Validate the choice response consumed by the router.
fn valid_choice(response: &Value, question: &str, options: &[&str]) -> bool {
    let response = response.get("result").unwrap_or(response);
    let answer = &response["answers"][question];
    let Some(choice) = answer["choice"].as_str() else { return false };
    let Some(probabilities) = answer["probabilities"].as_object() else { return false };
    if probabilities.len() != options.len() || !options.contains(&choice) { return false; }
    let mut sum = 0.0;
    for option in options {
        let Some(value) = probabilities.get(*option).and_then(Value::as_f64) else { return false };
        if !(0.0..=1.0).contains(&value) { return false; }
        sum += value;
    }
    (sum - 1.0_f64).abs() <= 0.02
}

impl Broker {
    pub(crate) fn decision_enabled(&self) -> Result<bool, BrokerError> {
        Ok(self.decision_identity()?.is_some())
    }

    pub(crate) fn decision_identity(&self) -> Result<Option<(String, String, String)>, BrokerError> {
        let Some(settings) = self.system_one_settings()?.filter(|s| s.enabled) else {
            return Ok(None);
        };
        let (_, catalog) = self.profile_file()?;
        if settings.profile.is_empty() || !catalog.entries.iter().any(|p| p.id == settings.profile) {
            return Ok(None);
        }
        let cfg = self.provider_config(&settings.profile)?;
        let model = if settings.model.trim().is_empty() { cfg.model } else { settings.model };
        if model.trim().is_empty() { return Ok(None); }
        Ok(Some((settings.profile, model, cfg.base_url)))
    }

    fn system_one_settings(&self) -> Result<Option<Settings>, BrokerError> {
        let (file, _) = self.profile_file()?;
        let Some(blob) = file.blobs.get(LABEL) else { return Ok(None) };
        let bytes = self.vault.open(LABEL, blob)?;
        // Previous development versions stored Cloudflare credentials here.
        // Do not attempt to interpret those credentials as a profile ID.
        Ok(serde_json::from_slice(&bytes).ok())
    }

    pub fn configure_system_one(&self, params: &Value) -> Result<Value, BrokerError> {
        let invalid = || BrokerError::Agent("ui.system_one.invalid".into());
        let (mut file, mut catalog) = self.profile_file()?;
        // Migrate settings saved by the earlier Cloudflare-only implementation.
        if let Some(blob) = file.blobs.get(LABEL) {
            let bytes = self.vault.open(LABEL, blob)?;
            let old: Value = serde_json::from_slice(&bytes)?;
            if let (Some(account), Some(token), Some(transport)) =
                (old["account"].as_str(), old["token"].as_str(), old["transport"].as_str())
            {
                let id: String = vault::random_bytes::<16>()?.iter().map(|b| format!("{b:02x}")).collect();
                let mut cfg = ProviderConfig::new(llm::ProviderKind::OpenAi, "@cf/cloudflare/clef-2");
                cfg.base_url = format!("https://api.cloudflare.com/client/v4/accounts/{account}/ai/run");
                cfg.extension_proxy = transport != "direct";
                cfg.userscript_proxy = transport == "userscript";
                catalog.entries.push(profiles::Profile { id: id.clone(), name: "Clef 2".into() });
                profiles::put(&self.vault, &mut file, &mut catalog, &id, "Clef 2", &cfg, token)?;
                let settings = Zeroizing::new(serde_json::to_vec(&Settings { enabled: true, profile: id, model: String::new() })?);
                file.blobs.insert(LABEL.into(), self.vault.seal(LABEL, &settings)?);
                storage::set(STORAGE_KEY, &file.to_json()?)?;
            }
        }
        if params["action"] == "get" {
            let settings = self.system_one_settings()?;
            let entries = catalog.entries.iter().map(|entry| {
                let cfg = self.read_provider_config(&file, &entry.id)?;
                Ok(json!({"id":entry.id,"name":entry.name,"model":cfg.model}))
            }).collect::<Result<Vec<_>, BrokerError>>()?;
            return Ok(json!({"enabled":settings.as_ref().is_some_and(|s| s.enabled),
                "profile":settings.as_ref().map(|s| s.profile.as_str()).unwrap_or_default(),
                "model":settings.map(|s| s.model).unwrap_or_default(), "profiles":entries}));
        }
        if params["action"] != "save" { return Err(invalid()); }
        let enabled = params["enabled"].as_bool().ok_or_else(invalid)?;
        let profile = params["profile"].as_str().unwrap_or("");
        if enabled {
            if !catalog.entries.iter().any(|p| p.id == profile) { return Err(invalid()); }
        }
        let model = params["model"].as_str().unwrap_or_default().trim();
        validate_model(model)?;
        let bytes = Zeroizing::new(serde_json::to_vec(&Settings { enabled, profile: profile.into(), model: model.into() })?);
        file.blobs.insert(LABEL.into(), self.vault.seal(LABEL, &bytes)?);
        storage::set(STORAGE_KEY, &file.to_json()?)?;
        self.configure_system_one(&json!({"action":"get"}))
    }

    #[cfg(target_arch = "wasm32")]
    pub async fn test_system_one(&self, profile: &str, model: &str) -> Result<Value, BrokerError> {
        let body = compatibility_test_body();
        let response = self.request_system_one(profile, model, &body, None).await?;
        if !valid_choice(&response, "color", &["blue", "red"])
            || !valid_choice(&response, "fruit", &["apple", "banana"]) {
            return Err(BrokerError::Agent("ui.system_one.test_format".into()));
        }
        let result = response.get("result").unwrap_or(&response);
        if result["answers"]["color"]["choice"] != "blue" || result["answers"]["fruit"]["choice"] != "banana" {
            return Err(BrokerError::Agent("ui.system_one.test_answer".into()));
        }
        Ok(json!({"ok":true}))
    }

    #[cfg(target_arch = "wasm32")]
    pub async fn decide_system_one(&self, body: &Value, trace: &crate::RequestTrace) -> Result<Option<Value>, BrokerError> {
        let Some(settings) = self.system_one_settings()?.filter(|s| s.enabled) else { return Ok(None) };
        if body.get("_wasm_agent_check_enabled") == Some(&json!(true)) {
            return Ok(Some(json!({"enabled":true})));
        }
        self.request_system_one(&settings.profile, &settings.model, body, Some(trace)).await.map(Some)
    }

    #[cfg(target_arch = "wasm32")]
    async fn request_system_one(&self, profile: &str, model: &str, body: &Value, trace: Option<&crate::RequestTrace>) -> Result<Value, BrokerError> {
        let (file, catalog) = self.profile_file()?;
        if !catalog.entries.iter().any(|entry| entry.id == profile) { return Err(BrokerError::Agent("ui.system_one.invalid".into())); }
        let secret_key = profiles::secret_key(profile);
        let mut cfg = self.read_provider_config(&file, profile)?;
        let model = model.trim();
        validate_model(model)?;
        if !model.is_empty() { cfg.model = model.into(); }
        let secret = self.vault.open(&secret_key, file.blobs.get(&secret_key).ok_or(BrokerError::Corrupt("profile key"))?)?;
        let secret = std::str::from_utf8(&secret).map_err(|_| BrokerError::Corrupt("profile key encoding"))?;
        let (url, payload) = decision_payload(&cfg, body)?;
        let mut headers = vec![llm::Header { name:"Content-Type", value:"application/json".into(), secret:false }];
        if cfg.requires_auth { headers.push(llm::Header { name:"Authorization", value:format!("Bearer {secret}"), secret:true }); }
        // Internal-scheme endpoints are served by a local plugin that may
        // cold-load a model (hundreds of MiB) on first call; the remote
        // 15s budget would always time out. Remote endpoints keep 15s.
        let budget = if url.starts_with("http://") || url.starts_with("https://") { 15 } else { 180 };
        let request = llm::HttpRequest { url, headers, body:serde_json::to_vec(&payload)? };
        let response = async {
            if !cfg.extension_proxy {
                let (status, bytes) = crate::fetch::send(&request).await?;
                if !(200..300).contains(&status) {
                    let detail = String::from_utf8_lossy(&bytes);
                    if let Some(key) = provider_error_key(Some(status), &detail) {
                        return Err(BrokerError::Agent(key.into()));
                    }
                    return Err(BrokerError::Web(format!("System 1 HTTP {status}")));
                }
                if bytes.len() > 65536 { return Err(BrokerError::Web("Invalid System 1 response".into())); }
                Ok(serde_json::from_slice(&bytes)?)
            } else {
                let companion = if cfg.userscript_proxy { "userscript" } else { cfg.extension_id.as_str() };
                let reply = crate::plan::bridge_traced(companion, "http", &crate::proxy_request(&request, "POST", false), trace).await
                    .map_err(|error| match provider_error_key(None, &error.to_string()) {
                        Some(key) => BrokerError::Agent(key.into()),
                        None => error,
                    })?;
                let body = reply.as_string().filter(|s| s.len() <= 65536).ok_or_else(|| BrokerError::Web("Invalid System 1 response".into()))?;
                Ok(serde_json::from_str(&body)?)
            }
        };
crate::network::timed(response, std::time::Duration::from_secs(budget), "System 1").await?
    }
}

fn validate_model(model: &str) -> Result<(), BrokerError> {
    if model.len() > 256 || model.split('/').any(|part| matches!(part, "." | ".."))
        || !model.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.:/@+".contains(&b)) {
        return Err(BrokerError::Agent("ui.system_one.invalid".into()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn validates_choice_probabilities_and_options() {
        let good = json!({"answers":{"color":{"choice":"blue","probabilities":{"blue":0.8,"red":0.2}}}});
        assert!(valid_choice(&good, "color", &["blue", "red"]));
        assert!(valid_choice(&json!({"result":good}), "color", &["blue", "red"]));
        assert!(!valid_choice(&json!({"answers":{"color":{"choice":"blue","probabilities":{"blue":0.8}}}}), "color", &["blue", "red"]));
        assert!(!valid_choice(&json!({"answers":{"color":{"choice":"blue","probabilities":{"blue":0.8,"red":0.9}}}}), "color", &["blue", "red"]));
    }

    #[test]
    fn cloudflare_openai_and_native_bases_use_workers_ai_run() {
        let mut cfg = ProviderConfig::new(llm::ProviderKind::OpenAi, "@cf/cloudflare/clef-2");
        for path in ["ai/v1", "ai/run"] {
            cfg.base_url = format!("https://api.cloudflare.com/client/v4/accounts/example/{path}");
            assert_eq!(decision_endpoint(&cfg).unwrap(), ("https://api.cloudflare.com/client/v4/accounts/example/ai/run/@cf/cloudflare/clef-2".into(), "clef-2".into()));
        }
        cfg.model = "clef-2".into();
        assert_eq!(decision_endpoint(&cfg).unwrap().0, "https://api.cloudflare.com/client/v4/accounts/example/ai/run/@cf/cloudflare/clef-2");
        cfg.base_url = "https://decisions.example/v1/systemone".into();
        assert_eq!(decision_endpoint(&cfg).unwrap(), (cfg.base_url.clone(), "clef-2".into()));
    }

    #[test]
    fn cloudflare_payload_has_all_required_fields() {
        let mut cfg = ProviderConfig::new(llm::ProviderKind::OpenAi, "@cf/cloudflare/clef-2");
        cfg.base_url = "https://api.cloudflare.com/client/v4/accounts/example/ai/v1".into();
        let input = json!({"state":"hello", "questions":{"route":{"type":"choice", "criteria":{"a":"A", "b":"B"}}}});
        let (url, payload) = decision_payload(&cfg, &input).unwrap();
        assert_eq!(url, "https://api.cloudflare.com/client/v4/accounts/example/ai/run/@cf/cloudflare/clef-2");
        assert_eq!(payload["model"], "clef-2");
        assert_eq!(payload["state"], "hello");
        assert_eq!(payload["questions"], input["questions"]);
        assert!(decision_payload(&cfg, &json!({"messages":[]})).is_err());
    }

    #[test]
    fn nvidia_base_and_explicit_endpoint_use_systemone() {
        let mut cfg = ProviderConfig::new(llm::ProviderKind::OpenAi, "nvidia/nemotron-3.5-decision-8b");
        for base in ["https://integrate.api.nvidia.com/v1", "https://integrate.api.nvidia.com/v1/", "https://integrate.api.nvidia.com/v1/systemone"] {
            cfg.base_url = base.into();
            let (endpoint, payload) = decision_payload(&cfg, &compatibility_test_body()).unwrap();
            assert_eq!(endpoint, "https://integrate.api.nvidia.com/v1/systemone");
            assert_eq!(payload["model"], cfg.model);
            assert_eq!(payload["questions"], compatibility_test_body()["questions"]);
            let mut chat = cfg.clone();
            chat.model = "nvidia/nemotron-3-super-120b-a12b".into();
            let request = llm::build_request(&chat, &[llm::ChatMessage::user("hello")], "key").unwrap();
            assert_eq!(request.url, "https://integrate.api.nvidia.com/v1/chat/completions");
        }
    }

    #[test]
    fn degraded_provider_function_is_classified_as_provider_side() {
        let detail = "Provider provider HTTP 400：Function id 'x': DEGRADED function cannot be invoked";
        assert_eq!(provider_error_key(Some(400), detail), Some("ui.system_one.provider_degraded"));
        assert_eq!(provider_error_key(None, detail), Some("ui.system_one.provider_degraded"));
        assert_eq!(provider_error_key(Some(403), ""), Some("ui.system_one.provider_auth"));
        assert_eq!(provider_error_key(Some(404), ""), Some("ui.system_one.provider_model_unavailable"));
        assert_eq!(provider_error_key(Some(503), ""), Some("ui.system_one.provider_unavailable"));
        assert_eq!(provider_error_key(Some(400), "invalid questions"), None);
    }

    #[test]
    fn compatibility_questions_include_required_choice_instructions() {
        let questions = compatibility_test_body()["questions"].as_object().unwrap().clone();
        for question in questions.values() {
            assert_eq!(question["type"], "choice");
            assert!(!question["instructions"].as_str().unwrap().is_empty());
            assert!(question["criteria"].as_object().unwrap().len() >= 2);
        }
    }
}
