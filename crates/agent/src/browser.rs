//! BrowserAutomation v1: bounded DOM actions, never model-supplied JavaScript.
use async_trait::async_trait;
use goose_provider_types::maybe_send::{MaybeSend, MaybeSync};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[cfg_attr(not(target_arch = "wasm32"), async_trait)]
#[cfg_attr(target_arch = "wasm32", async_trait(?Send))]
pub trait Browser: MaybeSend + MaybeSync {
    /// Host-selected companion, if this runtime exposes a browser-controller setting.
    async fn selected_transport(&self) -> Result<Option<String>, String> {
        Ok(None)
    }
    async fn call(&self, transport: &str, operation: &str, request: Value)
    -> Result<Value, String>;
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Binding {
    pub tab_id: u32,
    pub frame_id: u32,
    pub origin: String,
    pub nonce: String,
    pub expires_ms: u64,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Action {
    Click { node: String },
    Fill { node: String, value: String },
    Select { node: String, value: String },
    Scroll { x: i32, y: i32 },
    Navigate { url: String },
    Submit { node: String },
    Back,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ActionRequest {
    pub version: u8,
    pub request_id: String,
    pub binding: Binding,
    pub action: Action,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Node {
    pub id: String,
    pub role: String,
    pub name: String,
    pub value: Option<String>,
    pub rect: Rect,
    pub interactive: bool,
    pub disabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checked: Option<bool>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub options: Vec<SelectOption>,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SelectOption {
    pub value: String,
    pub name: String,
    pub disabled: bool,
    pub selected: bool,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Viewport {
    pub width: u32,
    pub height: u32,
    pub scroll_x: i32,
    pub scroll_y: i32,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Snapshot {
    pub version: u8,
    pub binding: Binding,
    pub url: String,
    pub title: String,
    pub nodes: Vec<Node>,
    pub viewport: Viewport,
    pub truncated: bool,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Capabilities {
    pub version: u8,
    pub available: bool,
    pub actions: Vec<String>,
    pub reason: Option<String>,
}
impl Default for Capabilities {
    fn default() -> Self {
        Self {
            version: 1,
            available: false,
            actions: vec![],
            reason: Some(
                "尚未連接網頁自動化 extension；OAuth/API proxy 不代表已啟用網頁控制".into(),
            ),
        }
    }
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ActionResult {
    pub version: u8,
    pub request_id: String,
    pub binding: Binding,
    pub success: bool,
    pub error: Option<String>,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Cancel {
    pub version: u8,
    pub request_id: String,
    pub binding: Binding,
}

/// One snapshot grants one action attempt. Navigation, timeout or a used nonce revokes it.
/// The extension must call this immediately before DOM access, after human approval.
pub struct Lease {
    binding: Binding,
    used: bool,
}
impl Lease {
    pub fn new(binding: Binding) -> Result<Self, String> {
        let origin = url::Url::parse(&binding.origin).map_err(|_| "invalid origin")?;
        if !matches!(origin.scheme(), "http" | "https")
            || origin.origin().ascii_serialization() != binding.origin
            || binding.nonce.len() < 32
        {
            return Err("invalid browser binding".into());
        }
        Ok(Self {
            binding,
            used: false,
        })
    }
    pub fn authorize(
        &mut self,
        request: &ActionRequest,
        current: &Binding,
        now_ms: u64,
    ) -> Result<(), String> {
        if request.version != 1 || request.request_id.is_empty() {
            return Err("unsupported request".into());
        }
        if self.used || now_ms >= self.binding.expires_ms {
            return Err("snapshot nonce expired or already used".into());
        }
        if &self.binding != current || request.binding != self.binding {
            return Err("tab/frame/origin/nonce binding changed; take another snapshot".into());
        }
        if let Action::Navigate { url } = &request.action {
            let target = url::Url::parse(url).map_err(|_| "invalid URL")?;
            if !matches!(target.scheme(), "http" | "https")
                || !target.username().is_empty()
                || target.password().is_some()
            {
                return Err("only http(s) navigation without URL credentials is allowed".into());
            }
        }
        self.used = true;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn binding() -> Binding {
        Binding {
            tab_id: 1,
            frame_id: 0,
            origin: "https://example.com".into(),
            nonce: "random-nonce-with-at-least-32-bytes".into(),
            expires_ms: 100,
        }
    }
    #[test]
    fn roundtrip_and_fail_closed_on_origin_tab_frame_expiry_or_replay() {
        let b = binding();
        let request = ActionRequest {
            version: 1,
            request_id: "r".into(),
            binding: b.clone(),
            action: Action::Click { node: "n1".into() },
        };
        assert_eq!(
            serde_json::from_str::<ActionRequest>(&serde_json::to_string(&request).unwrap())
                .unwrap(),
            request
        );
        for current in [
            Binding {
                origin: "https://evil.example".into(),
                ..b.clone()
            },
            Binding {
                tab_id: 2,
                ..b.clone()
            },
            Binding {
                frame_id: 1,
                ..b.clone()
            },
            Binding {
                nonce: "different-nonce-with-at-least-32-bytes".into(),
                ..b.clone()
            },
        ] {
            assert!(
                Lease::new(b.clone())
                    .unwrap()
                    .authorize(&request, &current, 1)
                    .is_err()
            );
        }
        assert!(
            Lease::new(b.clone())
                .unwrap()
                .authorize(&request, &b, 100)
                .is_err()
        );
        let mut lease = Lease::new(b.clone()).unwrap();
        lease.authorize(&request, &b, 1).unwrap();
        assert!(lease.authorize(&request, &b, 2).is_err());
        assert!(
            serde_json::from_str::<Action>(r#"{"type":"evaluate","code":"alert(1)"}"#).is_err()
        );
        assert_eq!(
            serde_json::from_str::<Action>(r#"{"type":"back"}"#).unwrap(),
            Action::Back
        );
    }
}
