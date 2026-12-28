//! Deployment settings for inference setup and Agent task availability.
use crate::{Broker, ProviderConfig, ProviderKind};

const BASES: Option<&str> = option_env!("WASM_AGENT_DOCUMENT_BASES");

pub fn document_bases() -> Option<Vec<&'static str>> {
    BASES.map(|list| {
        list.split(',')
            .map(str::trim)
            .filter(|s| valid_target_base(s, false))
            .collect()
    })
}

fn valid_target_base(base: &str, allow_plugin: bool) -> bool {
    let Ok(url) = url::Url::parse(base) else {
        return false;
    };
    (matches!(url.scheme(), "http" | "https")
        || allow_plugin && crate::fetch::is_proxy_scheme_url(base))
        && url.host().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
        && url.as_str().trim_end_matches('/') == base
        && llm::normalize_base_url(base).is_ok()
}

fn permitted(cfg: &ProviderConfig, bases: Option<&[&str]>) -> bool {
    let base = cfg.base_url.trim_end_matches('/');
    if cfg.decision_api.is_some() || !valid_target_base(base, bases.is_none()) {
        return false;
    }
    match bases {
        Some(approved) => {
            !cfg.extension_proxy
                && !cfg.userscript_proxy
                && cfg.kind != ProviderKind::ChatGptPlan
                && approved.contains(&base)
        }
        None => true,
    }
}

fn display_base(cfg: &ProviderConfig) -> &str {
    if cfg.kind == ProviderKind::ChatGptPlan {
        "https://api.openai.com / https://chatgpt.com"
    } else {
        &cfg.base_url
    }
}

impl Broker {
    pub fn document_target(&self) -> Option<(String, String)> {
        let cfg = self.current_config();
        let bases = document_bases();
        if bases.is_some() && (self.routes_enabled().ok()? || self.decision_enabled().ok()?) {
            return None;
        }
        permitted(&cfg, bases.as_deref()).then(|| (display_base(&cfg).to_owned(), cfg.model))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn managed_targets_remain_exact_and_direct() {
        let mut cfg = ProviderConfig::new(ProviderKind::OpenAi, "local");
        let managed = Some(&["https://inference.example.org/team/v1"][..]);
        cfg.base_url = "http://127.0.0.1:8080/v1".into();
        assert!(permitted(&cfg, None));
        assert!(!permitted(&cfg, managed));
        assert!(!permitted(&cfg, Some(&[])));
        for url in [
            "https://localhost.example.org",
            "http://localhost@evil.com",
            "https://inference.example.org/team/v10",
            "https://inference.example.org/team/v1?other",
            "custom://localhost/v1",
        ] {
            cfg.base_url = url.into();
            assert_eq!(
                permitted(&cfg, None),
                matches!(
                    url,
                    "https://localhost.example.org"
                        | "https://inference.example.org/team/v10"
                        | "custom://localhost/v1"
                )
            );
            assert!(!permitted(&cfg, managed));
        }
        cfg.base_url = "https://inference.example.org/team/v1/".into();
        assert!(permitted(&cfg, managed));
        assert!(permitted(&cfg, None));
        cfg.extension_proxy = true;
        assert!(!permitted(&cfg, managed));
        assert!(permitted(&cfg, None));
        let mut google = ProviderConfig::new(ProviderKind::Google, "gemini-test");
        google.base_url = "https://inference.example.org/team/v1".into();
        assert!(permitted(&google, managed));
        google.decision_api = Some("cloudflare".into());
        assert!(!permitted(&google, None));
    }
}
