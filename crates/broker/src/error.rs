use js_sys::Reflect;
use wasm_bindgen::JsValue;

#[derive(Debug, thiserror::Error)]
pub enum BrokerError {
    #[error("HTTP {status}：{message}")]
    Http {
        status: u16,
        retry_after_ms: Option<u64>,
        message: String,
    },
    #[error("{0}逾時")]
    Timeout(&'static str),
    #[error("已停止；已完成的工具操作仍保留")]
    Cancelled,
    #[error(transparent)]
    Vault(#[from] vault::VaultError),
    #[error(transparent)]
    Llm(#[from] llm::LlmError),
    #[error("browser error: {0}")]
    Web(String),
    #[error(
        "the browser/authenticator did not return a WebAuthn PRF result \
         (passkey PRF unsupported on this browser + OS + authenticator combination)"
    )]
    PrfUnsupported,
    #[error("驗證器有回應，但沒有帶回 WebAuthn PRF 結果。診斷：{0}")]
    PrfMissing(String),
    #[error(
        "這把 Passkey 建立時與之後驗證時算出的 PRF 不一致，無法用來加密。已取消設定，沒有儲存任何資料。"
    )]
    PrfInconsistent,
    #[error("{0}")]
    Agent(String),
    #[error("stored vault is corrupt: {0}")]
    Corrupt(&'static str),
    #[error("a vault already exists in this browser profile")]
    AlreadyInitialized,
    #[error("no vault found; run setup first")]
    NotInitialized,
    #[error("the passkey used does not match any key slot in this vault")]
    UnknownCredential,
    #[error("json: {0}")]
    Json(#[from] serde_json::Error),
}

/// `NotAllowedError: The operation either timed out or was not allowed…` etc.
pub(crate) fn describe_js_error(e: &JsValue) -> String {
    let field = |k: &str| {
        Reflect::get(e, &JsValue::from_str(k))
            .ok()
            .and_then(|v| v.as_string())
    };
    match (field("name"), field("message")) {
        (Some(n), Some(m)) => format!("{n}: {m}"),
        (_, Some(m)) => m,
        _ => e
            .as_string()
            .unwrap_or_else(|| "unknown JavaScript error".into()),
    }
}

impl From<JsValue> for BrokerError {
    fn from(e: JsValue) -> Self {
        BrokerError::Web(describe_js_error(&e))
    }
}
