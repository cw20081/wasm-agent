//! Feasibility primitives for the documented ChatGPT-plan OAuth flow.
//!
//! This deliberately contains no copied Goose/Codex client id and no undocumented device-code
//! endpoints. Goose's `chatgpt_codex` provider proves the subscription flow works, but its native
//! implementation listens on localhost. The public ChatGPT-plan flow currently requires the same
//! loopback redirect URI. An extension can potentially observe that navigation without a native
//! listener; `tools/chatgpt-plan-spike` exercises that path. URI validation alone cannot prove it.

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use sha2::{Digest, Sha256};

/// First-time registration client prescribed by the public ChatGPT-plan OAuth documentation.
pub const DYNAMIC_CLIENT_ID: &str = "dynamic_agent_client";
pub const AUTHORIZE_URL: &str = "https://auth.openai.com/api/accounts/authorize";
pub const TOKEN_URL: &str = "https://auth.openai.com/api/accounts/oauth/token";
pub const RESOURCE: &str = "https://api.openai.com/v1";
pub const PLAN_SCOPE: &str =
    "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";

/// An OAuth callback accepted by the public ChatGPT-plan flow.
///
/// A PWA origin and extension URL fail the documented redirect format check. This does not rule
/// out an extension observing the loopback redirect in the tab it created for authorization.
pub fn validate_plan_redirect_uri(uri: &str) -> Result<(), String> {
    let Some(rest) = uri.strip_prefix("http://127.0.0.1:") else {
        return Err(
            "ChatGPT-plan OAuth currently requires an http://127.0.0.1 loopback callback".into(),
        );
    };
    let Some((port, path)) = rest.split_once('/') else {
        return Err("OAuth callback must include /auth/callback".into());
    };
    if port.parse::<u16>().ok().filter(|p| *p != 0).is_none() || path != "auth/callback" {
        return Err("OAuth callback must be http://127.0.0.1:<port>/auth/callback".into());
    }
    Ok(())
}

/// Generate the values one authorization attempt must bind and validate.
#[derive(PartialEq, Eq)]
pub struct AuthorizationAttempt {
    pub client_id: String,
    pub host_id: String,
    pub agent_name: String,
    pub redirect_uri: String,
    pub state: String,
    pub nonce: String,
    pub code_verifier: String,
}

impl AuthorizationAttempt {
    pub fn new(
        host_id: impl Into<String>,
        agent_name: impl Into<String>,
        redirect_uri: impl Into<String>,
    ) -> Result<Self, String> {
        let redirect_uri = redirect_uri.into();
        validate_plan_redirect_uri(&redirect_uri)?;
        let host_id = host_id.into();
        let agent_name = agent_name.into();
        if host_id.trim().is_empty() || agent_name.trim().is_empty() {
            return Err("OAuth host id and agent name are required".into());
        }
        Ok(Self {
            client_id: DYNAMIC_CLIENT_ID.into(),
            host_id,
            agent_name,
            redirect_uri,
            state: random_urlsafe(32)?,
            nonce: random_urlsafe(32)?,
            code_verifier: random_urlsafe(48)?,
        })
    }

    /// Build the initial dynamic-registration request. The caller must retain this exact attempt
    /// until it has validated the callback's state and exchanged the returned code.
    pub fn authorize_url(&self) -> String {
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(self.code_verifier.as_bytes()));
        let fields = [
            ("client_id", self.client_id.as_str()),
            ("agent_name_hint", self.agent_name.as_str()),
            ("ext_agent_host_id", self.host_id.as_str()),
            ("response_type", "code"),
            ("redirect_uri", self.redirect_uri.as_str()),
            ("scope", PLAN_SCOPE),
            ("resource", RESOURCE),
            ("state", self.state.as_str()),
            ("nonce", self.nonce.as_str()),
            ("code_challenge_method", "S256"),
            ("code_challenge", challenge.as_str()),
        ];
        format!(
            "{AUTHORIZE_URL}?{}",
            fields
                .into_iter()
                .map(|(k, v)| format!("{k}={}", encode(v)))
                .collect::<Vec<_>>()
                .join("&")
        )
    }
}

fn random_urlsafe(bytes: usize) -> Result<String, String> {
    let mut value = vec![0; bytes];
    getrandom::fill(&mut value).map_err(|_| "browser CSPRNG unavailable".to_string())?;
    Ok(URL_SAFE_NO_PAD.encode(value))
}

pub(crate) fn encode(value: &str) -> String {
    value
        .bytes()
        .flat_map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                vec![b as char].into_iter().collect::<Vec<_>>()
            }
            _ => format!("%{b:02X}").chars().collect(),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn public_plan_flow_rejects_a_pwa_or_extension_callback() {
        let pwa =
            validate_plan_redirect_uri("https://agent.example.test/oauth/callback").unwrap_err();
        assert!(pwa.contains("127.0.0.1"));
        assert!(validate_plan_redirect_uri("chrome-extension://abc/callback").is_err());
    }

    #[test]
    fn authorization_request_has_the_required_plan_scope_and_pkce_binding() {
        let a = AuthorizationAttempt::new(
            "urn:uuid:host",
            "wasm-agent",
            "http://127.0.0.1:1455/auth/callback",
        )
        .unwrap();
        let url = a.authorize_url();
        assert!(url.starts_with(AUTHORIZE_URL));
        assert!(url.contains("client_id=dynamic_agent_client"));
        assert!(url.contains("chatgpt.tokens.use.direct"));
        assert!(url.contains("code_challenge_method=S256"));
        assert!(!url.contains(&a.code_verifier));
        assert!(url.contains("ext_agent_host_id=urn%3Auuid%3Ahost"));
    }

    #[test]
    fn malformed_loopback_callbacks_are_rejected() {
        for uri in [
            "http://localhost:1455/auth/callback",
            "http://127.0.0.1:0/auth/callback",
            "http://127.0.0.1:1455/callback",
        ] {
            assert!(validate_plan_redirect_uri(uri).is_err(), "{uri}");
        }
    }
}
