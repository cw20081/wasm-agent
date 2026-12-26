//! Read-only billing endpoints for the active inference credential. No URL or
//! header is supplied by the UI. Return only explicitly selected billing fields.
use super::{BLOB_API_KEY, Broker, BrokerError, ProviderConfig, ProviderKind};
use serde_json::{Value, json};

const ROUTER: &str = "OpenRouter";
const DEEP: &str = "DeepSeek";

fn provider(cfg: &ProviderConfig) -> Option<&'static str> {
    if !cfg.requires_auth || cfg.decision_api.is_some() {
        return None;
    }
    match (cfg.kind, cfg.base_url.trim_end_matches('/')) {
        (ProviderKind::OpenRouter | ProviderKind::OpenAi, "https://openrouter.ai/api/v1") => {
            Some(ROUTER)
        }
        (ProviderKind::OpenAi, "https://api.deepseek.com" | "https://api.deepseek.com/v1") => {
            Some(DEEP)
        }
        _ => None,
    }
}

fn interval(v: &Value) -> Option<&str> {
    v.as_str()
        .filter(|s| matches!(*s, "daily" | "weekly" | "monthly" | "yearly"))
}

fn key_budget(v: &Value) -> Option<Value> {
    let d = &v["data"];
    let b = &d["effective_budget"];
    let effective = b["limit_usd"].as_f64().and_then(|limit| Some(json!({
        "limit":limit, "remaining": b["remaining_usd"].as_f64()?,
        "spent": b["spend_usd"].as_f64(), "interval":interval(&b["reset_interval"]),
        "scope": b["scope"].as_str().filter(|s|matches!(*s,"member"|"workspace"|"key"|"organization"|"guardrail")),
    })));
    if effective.is_none() && !d["limit"].is_number() && !d["usage"].is_number() {
        return None;
    }
    Some(
        json!({"limit": d["limit"].as_f64(), "remaining":d["limit_remaining"].as_f64(),
        "interval":interval(&d["limit_reset"]), "lifetime":d["usage"].as_f64(), "effective": effective}),
    )
}

fn account(v: &Value) -> Option<Value> {
    let d = &v["data"];
    let total = d["total_credits"].as_f64()?;
    let spent = d["total_usage"].as_f64()?;
    Some(json!({"purchased":total,"spent":spent,"remaining":total-spent}))
}

fn balances(v: &Value) -> Option<Value> {
    let rows: Vec<_> = v["balance_infos"]
        .as_array()?
        .iter()
        .filter_map(|row| {
            let currency = row["currency"]
                .as_str()
                .filter(|s| matches!(*s, "CNY" | "USD"))?;
            let amount = row["total_balance"].as_str()?.parse::<f64>().ok()?;
            amount
                .is_finite()
                .then(|| json!({"currency":currency,"remaining":amount}))
        })
        .collect();
    (!rows.is_empty()).then(|| json!(rows))
}

// LiteLLM exposes per-key cost on inference responses. Never probe custom
// endpoints or send an API key in a query string to discover billing.
#[derive(Clone, Copy, serde::Serialize)]
pub(crate) struct KeyBudget {
    limit: f64,
    spent: f64,
    remaining: f64,
    observed: u64,
}

impl KeyBudget {
    pub(crate) fn from_headers(headers: &web_sys::Headers) -> Option<Self> {
        let read = |name: &str| {
            headers
                .get(name)
                .ok()??
                .parse::<f64>()
                .ok()
                .filter(|n| n.is_finite() && *n >= 0.)
        };
        let limit = read("x-litellm-key-max-budget")?;
        let spent = read("x-litellm-key-spend")?;
        Some(Self {
            limit,
            spent,
            remaining: limit - spent,
            observed: super::now_ms(),
        })
    }
}

impl Broker {
    pub fn last_key_budget(&self) -> Option<String> {
        self.key_budget
            .lock()
            .unwrap()
            .as_ref()
            .map(|b| json!(b).to_string())
    }
    pub fn budget_provider(&self) -> Option<&'static str> {
        provider(&self.current_config())
    }

    async fn billing_get(&self, url: &'static str) -> Result<Value, BrokerError> {
        let cfg = self.current_config();
        let secret = self.vault.open(BLOB_API_KEY, &self.api_key_blob)?;
        let token =
            std::str::from_utf8(&secret).map_err(|_| BrokerError::Corrupt("provider key"))?;
        if token.is_empty() {
            return Err(BrokerError::Corrupt("provider key"));
        }
        let req = llm::HttpRequest {
            url: url.into(),
            headers: vec![llm::Header {
                name: "authorization",
                value: format!("Bearer {token}"),
                secret: true,
            }],
            body: vec![],
        };
        #[cfg(target_arch = "wasm32")]
        if cfg.extension_proxy {
            let id = if cfg.userscript_proxy {
                "userscript"
            } else {
                &cfg.extension_id
            };
            let result =
                super::plan::bridge(id, "http", &super::proxy_request(&req, "GET", false)).await?;
            let text = zeroize::Zeroizing::new(
                result
                    .as_string()
                    .ok_or(BrokerError::Corrupt("budget response"))?,
            );
            return Ok(serde_json::from_str(&text)?);
        }
        let _ = cfg;
        let (status, body) = super::fetch::send_method(&req, "GET").await?;
        if status != 200 {
            return Err(BrokerError::Web(format!("HTTP {status}")));
        }
        Ok(serde_json::from_slice(&body)?)
    }

    pub async fn provider_budget(&self) -> Value {
        match self.budget_provider() {
            Some(ROUTER) => {
                let key = self
                    .billing_get("https://openrouter.ai/api/v1/key")
                    .await
                    .ok()
                    .and_then(|v| key_budget(&v));
                let credits = if key.is_some() {
                    self.billing_get("https://openrouter.ai/api/v1/credits")
                        .await
                        .ok()
                        .and_then(|v| account(&v))
                } else {
                    None
                };
                json!({"key":key,"account":credits})
            }
            Some(DEEP) => {
                json!({"balances":self.billing_get("https://api.deepseek.com/user/balance").await.ok().and_then(|v|balances(&v))})
            }
            _ => Value::Null,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn billing_origins_are_exact() {
        let mut c = ProviderConfig::new(ProviderKind::OpenRouter, "x");
        assert_eq!(provider(&c), Some(ROUTER));
        for base in [
            "https://openrouter.ai.evil/api/v1",
            "https://openrouter.ai/api/v1/proxy",
            "http://openrouter.ai/api/v1",
            "https://api.deepseek.com/v1",
        ] {
            c.base_url = base.into();
            assert_eq!(provider(&c), None);
        }
        c.kind = ProviderKind::OpenAi;
        assert_eq!(provider(&c), Some(DEEP));
        c.requires_auth = false;
        assert_eq!(provider(&c), None);
    }
    #[test]
    fn budget_fields_are_scoped_and_allowlisted() {
        let b=key_budget(&json!({"data":{"label":"private","usage":900,"limit":100,"limit_remaining":0,"limit_reset":"weekly","effective_budget":{"limit_usd":50,"remaining_usd":0,"spend_usd":51,"guardrail_id":"private"}}})).unwrap();
        assert_eq!(b["remaining"], 0.0);
        assert_eq!(b["effective"]["spent"], 51.0);
        assert!(!b.to_string().contains("private"));
        assert_eq!(
            account(&json!({"data":{"total_credits":9,"total_usage":11}})).unwrap()["remaining"],
            -2.0
        );
        assert!(account(&json!({"data":{"total_credits":10}})).is_none());
        assert!(
            balances(&json!({"balance_infos":[{"currency":"USD","total_balance":"NaN"}]}))
                .is_none()
        );
        assert!(key_budget(&json!({"data":{}})).is_none());
    }
}
