//! OAuth callback uses the extension. Broker owns credentials and chooses explicit direct fetch
//! or fixed extension HTTP proxy; both paths expose transient plaintext to browser runtime APIs.
//! Persistent records are sealed
//! with the existing vault DEK and purpose-bound AAD. No credentials enter provider config.
use crate::{Broker, BrokerError, ByteStream};

#[cfg(any(target_arch = "wasm32", test))]
fn plan_error(
    stage: &str,
    status: u16,
    body: &[u8],
    credential: &serde_json::Value,
) -> BrokerError {
    let parsed: serde_json::Value = serde_json::from_slice(body).unwrap_or_default();
    let mut message = parsed
        .pointer("/error/message")
        .or_else(|| parsed.get("detail"))
        .and_then(|v| v.as_str())
        .unwrap_or("伺服器未提供錯誤原因")
        .to_owned();
    for field in [
        "access_token",
        "refresh_token",
        "id_token",
        "client_id",
        "subject",
        "code",
        "code_verifier",
    ] {
        if let Some(secret) = credential[field].as_str().filter(|s| !s.is_empty()) {
            message = message.replace(secret, "[redacted]");
        }
    }
    BrokerError::Http {
        status,
        retry_after_ms: None,
        message: format!(
            "ChatGPT {stage}：{}",
            message.chars().take(600).collect::<String>()
        ),
    }
}

#[cfg(any(target_arch = "wasm32", test))]
fn api_request(
    path: &str,
    credential: &serde_json::Value,
    body: Vec<u8>,
) -> Result<llm::HttpRequest, BrokerError> {
    let token = credential["access_token"]
        .as_str()
        .ok_or(BrokerError::Corrupt("OAuth access token"))?;
    let mut headers = vec![
        llm::Header {
            name: "authorization",
            value: format!("Bearer {token}"),
            secret: true,
        },
        llm::Header {
            name: "content-type",
            value: "application/json".into(),
            secret: false,
        },
    ];
    if let Some(account) = credential["account_id"].as_str().filter(|s| !s.is_empty()) {
        headers.push(llm::Header {
            name: "chatgpt-account-id",
            value: account.into(),
            secret: true,
        });
    }
    Ok(llm::HttpRequest {
        url: format!("https://api.openai.com/v1/{path}"),
        body,
        headers,
    })
}

#[cfg(any(target_arch = "wasm32", test))]
fn responses_proxy_payload(
    credential: &serde_json::Value,
    request: &serde_json::Value,
) -> serde_json::Value {
    serde_json::json!({
        "route": if credential["auth_kind"] == "device" { "codex_responses" } else { "responses" },
        "token": credential["access_token"],
        "account_id": credential["account_id"],
        "body": request.to_string(),
    })
}

#[cfg(any(target_arch = "wasm32", test))]
fn plan_catalog_names(
    catalog: &serde_json::Value,
    device: bool,
) -> Result<Vec<String>, BrokerError> {
    let models = catalog["models"]
        .as_array()
        .ok_or_else(|| BrokerError::Web("ChatGPT 模型服務回傳了無法辨識的清單格式".into()))?;
    let mut models: Vec<_> = models
        .iter()
        .filter_map(|model| {
            if !matches!(model["visibility"].as_str(), Some("list"))
                && !(device && model["visibility"].is_null())
            {
                return None;
            }
            let slug = model["slug"]
                .as_str()
                .filter(|slug| !slug.trim().is_empty())?;
            Some((model["priority"].as_i64().unwrap_or(i64::MAX), slug))
        })
        .collect();
    if device {
        models.sort_by_key(|(priority, _)| *priority);
    }
    let mut seen = std::collections::HashSet::new();
    let names: Vec<String> = models
        .into_iter()
        .filter_map(|(_, slug)| seen.insert(slug).then(|| slug.to_owned()))
        .collect();
    if names.is_empty() {
        return Err(BrokerError::Web("ChatGPT 訂閱目前未回傳可選模型".into()));
    }
    Ok(names)
}

#[cfg(target_arch = "wasm32")]
async fn direct_models(
    broker: &Broker,
    credential: &serde_json::Value,
) -> Result<serde_json::Value, BrokerError> {
    if broker.cfg.extension_proxy || credential["auth_kind"] == "device" {
        return broker
            .proxy_json(
                if credential["auth_kind"] == "device" {
                    "codex_models"
                } else {
                    "models"
                },
                credential["access_token"].as_str(),
                "",
                credential["account_id"].as_str(),
            )
            .await;
    }
    let request = api_request("models", credential, vec![])?;
    let (status, bytes) = crate::fetch::send_method(&request, "GET")
        .await
        .map_err(|_| {
            BrokerError::Web("ChatGPT 模型清單直連失敗（網路或 CORS）；未轉送 extension".into())
        })?;
    if !(200..300).contains(&status) {
        return Err(plan_error("模型查詢", status, &bytes, credential));
    }
    Ok(serde_json::from_slice(&bytes)?)
}

#[cfg(target_arch = "wasm32")]
async fn direct_refresh(
    broker: &Broker,
    credential: &serde_json::Value,
    now_ms: f64,
) -> Result<serde_json::Value, BrokerError> {
    use crate::chatgpt_oauth::encode;
    let client = credential["client_id"]
        .as_str()
        .ok_or(BrokerError::Corrupt("OAuth client id"))?;
    let refresh = credential["refresh_token"]
        .as_str()
        .ok_or(BrokerError::Corrupt("OAuth refresh token"))?;
    let device = credential["auth_kind"] == "device";
    let mut body = format!(
        "grant_type=refresh_token&client_id={}&refresh_token={}",
        encode(client),
        encode(refresh)
    );
    if !device {
        body.push_str(&format!(
            "&resource={}",
            encode(crate::chatgpt_oauth::RESOURCE)
        ));
    }
    if broker.cfg.extension_proxy || device {
        let token = broker
            .proxy_json(
                if device { "codex_token" } else { "token" },
                None,
                &body,
                None,
            )
            .await?;
        return merge_refresh(credential, &token, now_ms);
    }
    let request = llm::HttpRequest {
        url: crate::chatgpt_oauth::TOKEN_URL.into(),
        body: body.into_bytes(),
        headers: vec![llm::Header {
            name: "content-type",
            value: "application/x-www-form-urlencoded".into(),
            secret: false,
        }],
    };
    let (status, bytes) = crate::fetch::send(&request).await.map_err(|_| {
        BrokerError::Web("ChatGPT refresh 直連失敗（網路或 CORS）；未轉送 extension".into())
    })?;
    let bytes = zeroize::Zeroizing::new(bytes);
    if !(200..300).contains(&status) {
        return Err(plan_error("更新授權", status, &bytes, credential));
    }
    merge_refresh(credential, &serde_json::from_slice(&bytes)?, now_ms)
}

#[cfg(target_arch = "wasm32")]
async fn direct_login(
    broker: &Broker,
    callback: &serde_json::Value,
) -> Result<serde_json::Value, BrokerError> {
    use crate::chatgpt_oauth::{RESOURCE, TOKEN_URL, encode};
    use wasm_bindgen::{JsCast, JsValue};
    let field = |name: &str| {
        callback[name]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or(BrokerError::Corrupt("OAuth callback context"))
    };
    let client = field("client_id")?;
    let device = callback["device"] == true;
    let mut form = format!(
        "grant_type=authorization_code&client_id={}&code={}&code_verifier={}&redirect_uri={}",
        encode(client),
        encode(field("code")?),
        encode(field("code_verifier")?),
        encode(if device {
            "https://auth.openai.com/deviceauth/callback"
        } else {
            "http://127.0.0.1:1455/auth/callback"
        })
    );
    if !device {
        form.push_str(&format!("&resource={}", encode(RESOURCE)));
    }
    let (token, keys) = if broker.cfg.extension_proxy || device {
        let token = broker
            .proxy_json(
                if device { "codex_token" } else { "token" },
                None,
                &form,
                None,
            )
            .await?;
        let keys = broker.proxy_json("jwks", None, "", None).await?;
        (token, serde_json::to_vec(&keys)?)
    } else {
        let request = llm::HttpRequest {
            url: TOKEN_URL.into(),
            body: form.into_bytes(),
            headers: vec![llm::Header {
                name: "content-type",
                value: "application/x-www-form-urlencoded".into(),
                secret: false,
            }],
        };
        let (status, bytes) = crate::fetch::send(&request).await.map_err(|_| {
            BrokerError::Web("ChatGPT token 交換直連失敗（網路或 CORS）；未轉送 extension".into())
        })?;
        let bytes = zeroize::Zeroizing::new(bytes);
        if !(200..300).contains(&status) {
            return Err(plan_error("交換授權", status, &bytes, callback));
        }
        let token: serde_json::Value = serde_json::from_slice(&bytes)?;
        if token["refresh_token"]
            .as_str()
            .filter(|s| !s.is_empty())
            .is_none()
        {
            return Err(BrokerError::Corrupt("OAuth refresh token missing"));
        }
        let jwks_request = llm::HttpRequest {
            url: "https://auth.openai.com/.well-known/jwks.json".into(),
            headers: vec![],
            body: vec![],
        };
        let (status, keys) = crate::fetch::send_method(&jwks_request, "GET")
            .await
            .map_err(|_| BrokerError::Web("OAuth JWKS 直連失敗（網路或 CORS）".into()))?;
        if status != 200 {
            return Err(plan_error("驗證金鑰", status, &keys, callback));
        }
        (token, keys)
    };
    if token["refresh_token"]
        .as_str()
        .filter(|s| !s.is_empty())
        .is_none()
    {
        return Err(BrokerError::Corrupt("OAuth refresh token missing"));
    }
    let window = js_sys::global();
    let verify: js_sys::Function =
        js_sys::Reflect::get(&window, &"wasmAgentValidateIdentity".into())?.dyn_into()?;
    let context = zeroize::Zeroizing::new(serde_json::json!({"id_token":token["id_token"], "client_id":client, "nonce":callback["nonce"], "device":device}).to_string());
    let promise: js_sys::Promise = verify
        .call2(
            &JsValue::NULL,
            &JsValue::from_str(&context),
            &JsValue::from_str(
                std::str::from_utf8(&keys).map_err(|_| BrokerError::Corrupt("OAuth JWKS"))?,
            ),
        )?
        .dyn_into()?;
    let subject = wasm_bindgen_futures::JsFuture::from(promise)
        .await?
        .as_string()
        .ok_or(BrokerError::Corrupt("OAuth subject"))?;
    let identity: serde_json::Value = serde_json::from_str(&subject)?;
    let previous = serde_json::json!({"client_id":client, "host_id":field("host_id")?, "subject":identity["subject"], "account_id":identity["account_id"], "auth_kind":if device { "device" } else { "callback" }, "id_token":token["id_token"]});
    merge_refresh(&previous, &token, js_sys::Date::now())
}

#[cfg(any(target_arch = "wasm32", test))]
fn merge_refresh(
    previous: &serde_json::Value,
    token: &serde_json::Value,
    now_ms: f64,
) -> Result<serde_json::Value, BrokerError> {
    let mut result = previous.clone();
    let access = token["access_token"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or(BrokerError::Corrupt("refresh access token"))?;
    let expires = token["expires_in"]
        .as_f64()
        .filter(|n| n.is_finite() && *n > 0.0)
        .ok_or(BrokerError::Corrupt("refresh expiry"))?;
    let scope = token
        .get("scope")
        .unwrap_or(&previous["scope"])
        .as_str()
        .unwrap_or("");
    if previous["auth_kind"] != "device"
        && !scope
            .split_whitespace()
            .any(|s| s == "chatgpt.tokens.use.direct")
    {
        return Err(BrokerError::Web(
            "ChatGPT-plan 授權已失效，請重新登入".into(),
        ));
    }
    result["access_token"] = access.into();
    result["expires_at"] = (now_ms + expires * 1000.0).into();
    result["scope"] = scope.into();
    if let Some(refresh) = token.get("refresh_token") {
        if refresh.as_str().filter(|s| !s.is_empty()).is_none() {
            return Err(BrokerError::Corrupt("rotated refresh token"));
        }
        result["refresh_token"] = refresh.clone();
    }
    // Preserve the identity validated at initial OAuth; do not trust an unverified new ID token.
    Ok(result)
}

/// Formatting already chose per-agent settings; broker supplies defaults only when absent.
#[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
fn prepare_plan_inference(
    body: &serde_json::Value,
    default_effort: Option<&str>,
) -> serde_json::Value {
    let mut request = body.clone();
    request["store"] = false.into();
    request["stream"] = true.into();
    if request.get("reasoning").is_none()
        && let Some(effort) = default_effort
    {
        request["reasoning"] = serde_json::json!({"effort":effort});
    }
    request
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn device_auto_and_picker_use_the_same_visible_catalog_priority() {
        let catalog = json!({"models": [
            {"slug":"hidden", "visibility":"hide", "priority":0},
            {"slug":"second", "visibility":"list", "priority":10},
            {"slug":"first", "visibility":"list", "priority":1},
            {"slug":"first", "visibility":"list"},
            {"slug":"legacy"}
        ]});
        assert_eq!(
            plan_catalog_names(&catalog, true).unwrap(),
            ["first", "second", "legacy"]
        );
        assert_eq!(
            plan_catalog_names(&catalog, false).unwrap(),
            ["second", "first"]
        );
        assert!(plan_catalog_names(&json!({"models":[]}), true).is_err());
    }
    #[test]
    fn device_credentials_refresh_without_direct_scope_and_keep_identity() {
        let previous = json!({"auth_kind":"device", "subject":"verified", "account_id":"account", "refresh_token":"old"});
        let next = merge_refresh(
            &previous,
            &json!({"access_token":"new", "refresh_token":"rotated", "expires_in":3600}),
            1000.0,
        )
        .unwrap();
        assert_eq!(next["subject"], "verified");
        assert_eq!(next["account_id"], "account");
        assert_eq!(next["refresh_token"], "rotated");
        let request = responses_proxy_payload(&next, &json!({"model":"example"}));
        assert_eq!(request["route"], "codex_responses");
        assert_eq!(request["account_id"], "account");
        assert_eq!(request["token"], "new");
    }
    #[test]
    fn plan_transport_keeps_worker_effort_separate_from_lead_defaults() {
        let request = prepare_plan_inference(
            &json!({"model":"worker","reasoning":{"effort":"high"},"store":true}),
            Some("low"),
        );
        assert_eq!(request["reasoning"]["effort"], "high");
        assert_eq!(request["model"], "worker");
        assert_eq!(request["store"], false);
        assert_eq!(request["stream"], true);
        assert_eq!(
            prepare_plan_inference(&json!({"model":"lead"}), Some("low"))["reasoning"]["effort"],
            "low"
        );
    }
    #[test]
    fn refresh_preserves_verified_identity_and_rotates_credentials() {
        let previous = json!({"access_token":"old", "refresh_token":"old-refresh", "scope":"chatgpt.tokens.use.direct", "subject":"verified", "id_token":"verified-id"});
        let result = merge_refresh(&previous, &json!({"access_token":"new", "refresh_token":"rotated", "expires_in":3600, "id_token":"unverified-id"}), 1000.0).unwrap();
        assert_eq!(result["refresh_token"], "rotated");
        assert_eq!(result["id_token"], "verified-id");
        assert_eq!(result["expires_at"], 3601000.0);
        assert_eq!(
            merge_refresh(
                &previous,
                &json!({"access_token":"new", "expires_in":3600}),
                0.0
            )
            .unwrap()["refresh_token"],
            "old-refresh"
        );
        assert!(
            merge_refresh(
                &previous,
                &json!({"access_token":"new", "expires_in":3600, "scope":"openid"}),
                0.0
            )
            .is_err()
        );
    }
    #[test]
    fn direct_requests_use_fixed_endpoint_and_redact_credentials_from_diagnostics() {
        let credential = json!({"access_token":"SECRET-TOKEN"});
        let request = api_request("responses", &credential, vec![]).unwrap();
        assert_eq!(request.url, "https://api.openai.com/v1/responses");
        assert!(!format!("{request:?}").contains("SECRET-TOKEN"));
        let error = plan_error(
            "推論",
            400,
            br#"{"detail":"Rejected SECRET-TOKEN"}"#,
            &credential,
        );
        assert!(!error.to_string().contains("SECRET-TOKEN"));
        assert!(error.to_string().contains("Rejected [redacted]"));
    }
}

#[cfg(target_arch = "wasm32")]
pub(crate) struct OriginLock(js_sys::Function);
#[cfg(target_arch = "wasm32")]
impl Drop for OriginLock {
    fn drop(&mut self) {
        let _ = self.0.call0(&wasm_bindgen::JsValue::NULL);
    }
}
#[cfg(target_arch = "wasm32")]
pub(crate) async fn origin_lock() -> Result<OriginLock, BrokerError> {
    use wasm_bindgen::{JsCast, JsValue};
    let window = js_sys::global();
    let function: js_sys::Function =
        js_sys::Reflect::get(&window, &"wasmAgentPlanLock".into())?.dyn_into()?;
    let promise: js_sys::Promise = function.call0(&JsValue::NULL)?.dyn_into()?;
    Ok(OriginLock(
        wasm_bindgen_futures::JsFuture::from(promise)
            .await?
            .dyn_into()?,
    ))
}

#[cfg(target_arch = "wasm32")]
pub(crate) async fn bridge(
    id: &str,
    operation: &str,
    payload: &serde_json::Value,
) -> Result<wasm_bindgen::JsValue, BrokerError> {
    use wasm_bindgen::{JsCast, JsValue};
    if operation == "http" {
        let url = match payload.get("route").and_then(|v| v.as_str()) {
            Some("provider" | "artifact") => payload.get("url").and_then(|v| v.as_str()),
            Some("codex_models" | "codex_responses") => Some("https://chatgpt.com"),
            Some("codex_token" | "token" | "jwks") => Some("https://auth.openai.com"),
            Some("models" | "responses" | "chat") => Some("https://api.openai.com"),
            _ => None,
        }.ok_or_else(|| BrokerError::Web("Unknown network route".into()))?;
        crate::fetch::authorize_network(url).await?;
    }
    let window = js_sys::global();
    let function: js_sys::Function = js_sys::Reflect::get(&window, &"wasmAgentPlan".into())?
        .dyn_into()
        .map_err(|_| BrokerError::Web("ChatGPT extension bridge 尚未載入".into()))?;
    let json = zeroize::Zeroizing::new(payload.to_string());
    let promise: js_sys::Promise = function
        .call3(
            &JsValue::NULL,
            &id.into(),
            &operation.into(),
            &JsValue::from_str(&json),
        )?
        .dyn_into()?;
    struct PendingBridge(Option<js_sys::Function>);
    impl Drop for PendingBridge {
        fn drop(&mut self) {
            if let Some(cancel) = &self.0 {
                let _ = cancel.call0(&JsValue::NULL);
            }
        }
    }
    let mut pending = PendingBridge(
        js_sys::Reflect::get(&promise, &"cancel".into())?
            .dyn_into()
            .ok(),
    );
    let result = crate::network::timed(
        wasm_bindgen_futures::JsFuture::from(promise),
        std::time::Duration::from_secs(if operation == "login" { 960 } else { 30 }),
        "Extension 回應",
    )
    .await?
    .map_err(|error| {
        let status = js_sys::Reflect::get(&error, &"status".into())
            .ok()
            .and_then(|s| s.as_f64());
        if let Some(status) = status {
            BrokerError::Http {
                status: status as u16,
                retry_after_ms: js_sys::Reflect::get(&error, &"retry_after_ms".into())
                    .ok()
                    .and_then(|v| v.as_f64())
                    .map(|v| v as u64),
                message: crate::error::describe_js_error(&error),
            }
        } else {
            BrokerError::from(error)
        }
    })?;
    pending.0 = None;
    Ok(result)
}

/// Browser control uses the companion bridge independently of the active provider.
#[cfg(target_arch = "wasm32")]
pub fn browser_controller_transport() -> &'static str {
    let configured = web_sys::window()
        .and_then(|w| w.local_storage().ok().flatten())
        .and_then(|s| s.get_item("wasm-agent-browser-controller").ok().flatten())
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok());
    if configured
        .as_ref()
        .and_then(|v| v.get("transport"))
        .and_then(|v| v.as_str())
        == Some("userscript")
    {
        "userscript"
    } else {
        "extension"
    }
}

#[cfg(target_arch = "wasm32")]
pub async fn browser_bridge(
    transport: &str,
    payload: &serde_json::Value,
) -> Result<serde_json::Value, BrokerError> {
    let id = match transport {
        "extension" => "auto",
        "userscript" => "userscript",
        _ => return Err(BrokerError::Web("Invalid browser transport".into())),
    };
    let navigation = match payload.get("op").and_then(|v| v.as_str()) {
        Some("open") => payload.get("url").and_then(|v| v.as_str()),
        Some("action") if payload.pointer("/request/action/type").and_then(|v| v.as_str()) == Some("navigate") => payload.pointer("/request/action/url").and_then(|v| v.as_str()),
        _ => None,
    };
    if let Some(url) = navigation { crate::fetch::authorize_network(url).await?; }
    let mut payload = payload.clone();
    if payload.get("op").and_then(|v| v.as_str()) == Some("open") {
        let settings = web_sys::window()
            .and_then(|w| w.local_storage().ok().flatten())
            .and_then(|s| s.get_item("wasm-agent-browser-controller").ok().flatten())
            .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
            .unwrap_or_else(|| serde_json::json!({}));
        if let Some(object) = payload.as_object_mut() {
            object.insert("window_options".into(), settings);
        }
    }
    let result = bridge(id, "browser", &payload).await?;
    let text = result
        .as_string()
        .ok_or(BrokerError::Corrupt("browser result"))?;
    Ok(serde_json::from_str(&text)?)
}

impl Broker {
    pub(crate) fn plan_location(id: &str, field: &str) -> (String, String) {
        if id == "default" {
            (
                format!("wasm-agent/providers/chatgpt-plan/{field}.enc"),
                format!("provider/chatgpt-plan/{field}"),
            )
        } else {
            (
                format!("wasm-agent/providers/{id}/chatgpt-plan/{field}.enc"),
                format!("provider/{id}/chatgpt-plan/{field}"),
            )
        }
    }

    #[cfg(target_arch = "wasm32")]
    async fn proxy_json(
        &self,
        route: &str,
        token: Option<&str>,
        body: &str,
        account_id: Option<&str>,
    ) -> Result<serde_json::Value, BrokerError> {
        let id = self.vault.open(crate::BLOB_API_KEY, &self.api_key_blob)?;
        let id = std::str::from_utf8(&id).map_err(|_| BrokerError::Corrupt("extension id"))?;
        let result = bridge(
            if self.cfg.userscript_proxy {
                "userscript"
            } else {
                id
            },
            "http",
            &serde_json::json!({"route":route,"token":token,"body":body,"account_id":account_id}),
        )
        .await?;
        let text = zeroize::Zeroizing::new(
            result
                .as_string()
                .ok_or(BrokerError::Corrupt("extension HTTP result"))?,
        );
        Ok(serde_json::from_str(&text)?)
    }
    pub async fn forget_plan_login(&self) -> Result<(), BrokerError> {
        let _guard = self.plan_lock.lock().await;
        #[cfg(target_arch = "wasm32")]
        let _origin = origin_lock().await?;
        crate::opfs::delete(&Self::plan_location(&self.profile_id, "credential").0).await
    }
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) async fn open_plan_stream(
        &self,
        _: &serde_json::Value,
    ) -> Result<ByteStream, BrokerError> {
        Err(BrokerError::Web(
            "ChatGPT plan requires the browser extension".into(),
        ))
    }

    #[cfg(target_arch = "wasm32")]
    async fn plan_credential(&self) -> Result<(String, serde_json::Value), BrokerError> {
        if self.background_plan.is_none() {
            self.profile_file()?;
        }
        use serde_json::json;
        use zeroize::Zeroizing;
        let id = self.vault.open(crate::BLOB_API_KEY, &self.api_key_blob)?;
        let id = std::str::from_utf8(&id).map_err(|_| BrokerError::Corrupt("extension id"))?;
        llm::validate_provider_secret(crate::ProviderKind::ChatGptPlan, id)?;
        if let Some(crate::background::PlanCapability::Extension { access }) = &self.background_plan
        {
            let credential: serde_json::Value = serde_json::from_str(access)?;
            if credential["expires_at"].as_f64().unwrap_or_default()
                <= js_sys::Date::now() + 60_000.0
            {
                return Err(BrokerError::Agent("BG_PLAN_EXPIRED".into()));
            }
            return Ok((id.to_owned(), credential));
        }
        let (path_owned, key_owned) = match self.background_plan.as_ref() {
            Some(crate::background::PlanCapability::Direct { path, label, .. }) => (
                path.clone(),
                label.strip_prefix("blob:").unwrap_or(label).to_owned(),
            ),
            _ => Self::plan_location(&self.profile_id, "credential"),
        };
        let (path, key) = (path_owned.as_str(), key_owned.as_str());
        let mut credential = match crate::opfs::get(path).await? {
            Some(ciphertext) => {
                let plain = Zeroizing::new(self.open_blob(key, &ciphertext)?);
                serde_json::from_slice::<serde_json::Value>(&plain)?
            }
            None => {
                if self.background_plan.is_some() {
                    return Err(BrokerError::Agent("BG_LOGIN_REQUIRED".into()));
                }
                let (host_path_owned, host_key_owned) =
                    Self::plan_location(&self.profile_id, "host");
                let (host_path, host_key) = (host_path_owned.as_str(), host_key_owned.as_str());
                let host = match crate::opfs::get(host_path).await? {
                    Some(sealed) => String::from_utf8(self.open_blob(host_key, &sealed)?)
                        .map_err(|_| BrokerError::Corrupt("OAuth host identity"))?,
                    None => {
                        let mut bytes = vault::random_bytes::<16>()?;
                        bytes[6] = (bytes[6] & 0x0f) | 0x40;
                        bytes[8] = (bytes[8] & 0x3f) | 0x80;
                        let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
                        let host = format!(
                            "urn:uuid:{}-{}-{}-{}-{}",
                            &hex[..8],
                            &hex[8..12],
                            &hex[12..16],
                            &hex[16..20],
                            &hex[20..]
                        );
                        crate::opfs::put(host_path, &self.seal_blob(host_key, host.as_bytes())?)
                            .await?;
                        host
                    }
                };
                let result = bridge(
                    if self.cfg.userscript_proxy {
                        "userscript"
                    } else {
                        id
                    },
                    "login",
                    &json!({"host_id": host, "device":self.cfg.device_login}),
                )
                .await?;
                let text = Zeroizing::new(
                    result
                        .as_string()
                        .ok_or(BrokerError::Corrupt("OAuth result"))?,
                );
                let callback: serde_json::Value = serde_json::from_str(&text)?;
                let c = direct_login(self, &callback).await?;
                let sealed =
                    self.seal_blob(key, zeroize::Zeroizing::new(c.to_string()).as_bytes())?;
                crate::opfs::put(path, &sealed).await?;
                c
            }
        };
        let now = js_sys::Date::now();
        if credential["expires_at"].as_f64().unwrap_or(0.0) <= now + 60_000.0 {
            credential = direct_refresh(self, &credential, now).await?;
            let text = Zeroizing::new(credential.to_string());
            // Commit the rotated refresh token before permitting another request.
            crate::opfs::put(path, &self.seal_blob(key, text.as_bytes())?).await?;
        }
        Ok((id.to_owned(), credential))
    }

    /// Model catalog is fetched transiently; no account metadata is stored as plaintext.
    pub async fn plan_model_names(&self) -> Result<Vec<String>, BrokerError> {
        #[cfg(not(target_arch = "wasm32"))]
        return Err(BrokerError::Web(
            "ChatGPT plan requires the browser extension".into(),
        ));
        #[cfg(target_arch = "wasm32")]
        {
            if self.cfg.kind != crate::ProviderKind::ChatGptPlan {
                return Err(BrokerError::Web(
                    "請先儲存 ChatGPT-plan provider 並重新解鎖".into(),
                ));
            }
            let _guard = self.plan_lock.lock().await;
            let _origin = origin_lock().await?;
            let (_, credential) = self.plan_credential().await?;
            let catalog = direct_models(self, &credential).await?;
            plan_catalog_names(&catalog, credential["auth_kind"] == "device")
        }
    }

    #[cfg(target_arch = "wasm32")]
    pub(crate) async fn open_plan_stream(
        &self,
        body: &serde_json::Value,
    ) -> Result<ByteStream, BrokerError> {
        let _guard = self.plan_lock.lock().await;
        let _origin = origin_lock().await?;
        let (id, credential) = self.plan_credential().await?;
        let mut request =
            prepare_plan_inference(body, self.current_config().reasoning_effort.as_deref());
        if request["model"] == "auto" {
            let catalog = direct_models(self, &credential).await?;
            let model =
                plan_catalog_names(&catalog, credential["auth_kind"] == "device")?.remove(0);
            request["model"] = model.into();
        }
        if self.cfg.extension_proxy || credential["auth_kind"] == "device" {
            let result = bridge(
                if self.cfg.userscript_proxy {
                    "userscript"
                } else {
                    &id
                },
                "http",
                &responses_proxy_payload(&credential, &request),
            )
            .await?;
            return ByteStream::from_bridge(result).map(ByteStream::require_plan_completion);
        }
        let http = api_request("responses", &credential, serde_json::to_vec(&request)?)?;
        let result = crate::fetch::open_stream(&http).await.map_err(|_| {
            BrokerError::Web("ChatGPT Responses 直連失敗（網路或 CORS）；未轉送 extension".into())
        })?;
        result
            .map(ByteStream::require_plan_completion)
            .map_err(|(status, body, retry_after_ms)| {
                let mut error = plan_error("Responses 推論", status, &body, &credential);
                if let BrokerError::Http {
                    retry_after_ms: delay,
                    ..
                } = &mut error
                {
                    *delay = retry_after_ms;
                }
                error
            })
    }
}

#[cfg(target_arch = "wasm32")]
impl crate::Broker {
    /// For extension work, hand off access only. The website retains sole
    /// ownership of the refresh token and the encrypted credential file.
    pub async fn prepare_background_provider(
        &self,
        provider: &str,
        due: Option<u64>,
        recurring: bool,
    ) -> Result<zeroize::Zeroizing<String>, BrokerError> {
        use crate::background::PlanCapability;
        use zeroize::Zeroizing;
        let Ok((mut config, id, mut capability)) =
            serde_json::from_str::<(crate::ProviderConfig, Zeroizing<String>, PlanCapability)>(
                provider,
            )
        else {
            return Ok(Zeroizing::new(provider.to_owned()));
        };
        let _guard = self.plan_lock.lock().await;
        let _origin = origin_lock().await?;
        let PlanCapability::Direct { path, label, .. } = &capability else {
            return Err(BrokerError::Agent("BG_LOGIN_REQUIRED".into()));
        };
        let ciphertext = crate::opfs::get(path)
            .await?
            .ok_or_else(|| BrokerError::Agent("BG_LOGIN_REQUIRED".into()))?;
        let name = label
            .strip_prefix("blob:")
            .ok_or(BrokerError::Corrupt("OAuth label"))?;
        let plaintext = Zeroizing::new(self.open_blob(name, &ciphertext)?);
        let mut credential: serde_json::Value = serde_json::from_slice(&plaintext)?;
        if credential["auth_kind"] == "device" && !config.userscript_proxy {
            config.extension_proxy = true;
        }
        if config.extension_proxy && !config.userscript_proxy {
            if recurring {
                return Err(BrokerError::Agent("BG_PLAN_EXPIRED".into()));
            }
            let now = js_sys::Date::now();
            if credential["expires_at"].as_f64().unwrap_or_default() <= now + 60_000.0
                && *path == Self::plan_location(&self.profile_id, "credential").0
            {
                credential = direct_refresh(self, &credential, now).await?;
                let clear = Zeroizing::new(credential.to_string());
                crate::opfs::put(path, &self.seal_blob(name, clear.as_bytes())?).await?;
            }
            let expires = credential["expires_at"].as_f64().unwrap_or_default();
            if expires <= due.map(|time| time as f64).unwrap_or(now) + 60_000.0 {
                return Err(BrokerError::Agent("BG_PLAN_EXPIRED".into()));
            }
            let access = serde_json::json!({
                "access_token": credential["access_token"],
                "auth_kind": credential["auth_kind"],
                "account_id": credential["account_id"],
                "expires_at": credential["expires_at"],
            });
            capability = PlanCapability::Extension {
                access: Zeroizing::new(access.to_string()),
            };
        }
        Ok(Zeroizing::new(serde_json::to_string(&(
            config, id, capability,
        ))?))
    }
}
