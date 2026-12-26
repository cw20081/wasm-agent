//! WebAuthn + PRF extension, driven from Rust through `js_sys::Reflect`.
//!
//! We use the passkey as a *key-derivation device*, not for authentication: no
//! server ever sees the assertion, so the signature is ignored. The proof that
//! the user holds the right passkey is that the PRF output successfully
//! unwraps the DEK (an AEAD tag failure means "wrong passkey").
//!
//! Plain `Reflect` is used instead of typed `web_sys` WebAuthn bindings because
//! those are gated behind `--cfg=web_sys_unstable_apis`.
//!
//! Unavoidable JS exposure: `navigator.credentials.*` is a JS API, so the 32-byte
//! PRF output lands in a JS `ArrayBuffer` first. We copy it into a `Zeroizing`
//! Rust array and immediately overwrite the JS copy with zeros.

use js_sys::{Array, Function, Object, Promise, Reflect, Uint8Array};
use wasm_bindgen::{JsCast, JsValue};
use wasm_bindgen_futures::JsFuture;
use zeroize::Zeroizing;

use crate::error::BrokerError;

const TIMEOUT_MS: u32 = 120_000;

type Prf = Zeroizing<[u8; 32]>;

fn set(o: &Object, key: &str, val: impl Into<JsValue>) -> Result<(), BrokerError> {
    Reflect::set(o, &JsValue::from_str(key), &val.into())?;
    Ok(())
}

fn get(o: &JsValue, key: &str) -> Result<JsValue, BrokerError> {
    Ok(Reflect::get(o, &JsValue::from_str(key))?)
}

fn absent(v: &JsValue) -> bool {
    v.is_undefined() || v.is_null()
}

fn js_bytes(b: &[u8]) -> Uint8Array {
    Uint8Array::from(b) // copies into a fresh JS buffer
}

/// WebAuthn's RP ID must be a domain. On an IP address the browser fails with the cryptic
/// "SecurityError: This is an invalid domain.", so check first.
fn ensure_domain_origin() -> Result<(), BrokerError> {
    let host = web_sys::window()
        .and_then(|w| w.location().hostname().ok())
        .unwrap_or_default();
    if host.parse::<std::net::IpAddr>().is_ok() || host.starts_with('[') {
        return Err(BrokerError::Web(format!(
            "Passkey 不能在 IP 位址（{host}）上使用。請改用 http://localhost:埠號 \
             或 https://你的網域 開啟此頁。"
        )));
    }
    Ok(())
}

fn credentials() -> Result<JsValue, BrokerError> {
    ensure_domain_origin()?;
    let window = web_sys::window().ok_or_else(|| BrokerError::Web("no window object".into()))?;
    let creds = Reflect::get(&window.navigator(), &JsValue::from_str("credentials"))?;
    if absent(&creds) {
        return Err(BrokerError::Web(
            "WebAuthn is unavailable (needs a secure context: https:// or localhost)".into(),
        ));
    }
    Ok(creds)
}

async fn invoke(creds: &JsValue, method: &str, options: &Object) -> Result<JsValue, BrokerError> {
    let f: Function = get(creds, method)?
        .dyn_into()
        .map_err(|_| BrokerError::Web(format!("navigator.credentials.{method} is missing")))?;
    let ceremony_error = |error: JsValue| {
        let name = get(&error, "name").ok().and_then(|v| v.as_string())
            .filter(|v| !v.is_empty() && v.len() <= 64 && v.bytes().all(|b| b.is_ascii_alphabetic()))
            .unwrap_or_else(|| "WebAuthnError".into());
        BrokerError::Web(format!("{method}: {name}"))
    };
    let promise: Promise = f
        .call1(creds, options).map_err(&ceremony_error)?
        .dyn_into()
        .map_err(|_| BrokerError::Web(format!("credentials.{method} did not return a Promise")))?;
    JsFuture::from(promise).await.map_err(ceremony_error)
}

fn extension_results(cred: &JsValue) -> Result<JsValue, BrokerError> {
    let f: Function = get(cred, "getClientExtensionResults")?
        .dyn_into()
        .map_err(|_| BrokerError::Web("not a PublicKeyCredential".into()))?;
    Ok(f.call0(cred)?)
}

fn raw_id(cred: &JsValue) -> Result<Vec<u8>, BrokerError> {
    Ok(Uint8Array::new(&get(cred, "rawId")?).to_vec())
}

/// `clientExtensionResults.prf.results.first`, if present.
fn prf_first(ext: &JsValue) -> Result<Option<Prf>, BrokerError> {
    let prf = get(ext, "prf")?;
    if absent(&prf) {
        return Ok(None);
    }
    let results = get(&prf, "results")?;
    if absent(&results) {
        return Ok(None);
    }
    let first = get(&results, "first")?;
    if absent(&first) {
        return Ok(None);
    }
    let view = Uint8Array::new(&first);
    if view.length() != 32 {
        return Err(BrokerError::Web("unexpected PRF output length".into()));
    }
    let mut out = Zeroizing::new([0u8; 32]);
    view.copy_to(&mut out[..]);
    view.fill(0, 0, 32); // wipe the JS-side copy
    Ok(Some(out))
}

fn prf_extension(salt: &[u8; 32]) -> Result<Object, BrokerError> {
    let eval = Object::new();
    set(&eval, "first", js_bytes(salt))?;
    let prf = Object::new();
    set(&prf, "eval", eval)?;
    let ext = Object::new();
    set(&ext, "prf", prf)?;
    Ok(ext)
}

/// Create a new passkey. Returns `(credential_id, prf_output_if_returned)`.
///
/// Many authenticators only report `prf.enabled = true` at creation time and
/// compute outputs on a later `get()`; the caller falls back to [`prf_get`].
pub async fn create_passkey(prf_salt: &[u8; 32]) -> Result<(Vec<u8>, Option<Prf>), BrokerError> {
    let creds = credentials()?;
    let challenge = vault::random_bytes::<32>()?; // local-only: nothing verifies it
    let user_id = vault::random_bytes::<16>()?;

    let rp = Object::new();
    set(&rp, "name", "Wasm Agent")?; // `id` omitted => bound to this origin's domain

    let user = Object::new();
    set(&user, "id", js_bytes(&user_id))?;
    set(&user, "name", "local-user")?;
    set(&user, "displayName", "Local user")?;

    let params = Array::new();
    for alg in [-7, -257] {
        // ES256, RS256
        let p = Object::new();
        set(&p, "type", "public-key")?;
        set(&p, "alg", alg)?;
        params.push(&p);
    }

    let selection = Object::new();
    set(&selection, "residentKey", "preferred")?;
    set(&selection, "userVerification", "required")?;

    let public_key = Object::new();
    set(&public_key, "rp", rp)?;
    set(&public_key, "user", user)?;
    set(&public_key, "challenge", js_bytes(&challenge))?;
    set(&public_key, "pubKeyCredParams", params)?;
    set(&public_key, "authenticatorSelection", selection)?;
    set(&public_key, "attestation", "none")?;
    set(&public_key, "timeout", TIMEOUT_MS)?;
    set(&public_key, "extensions", prf_extension(prf_salt)?)?;

    let options = Object::new();
    set(&options, "publicKey", public_key)?;

    let cred = invoke(&creds, "create", &options).await?;
    let ext = extension_results(&cred)?;
    let prf = get(&ext, "prf")?;
    let enabled = if absent(&prf) { None } else { get(&prf, "enabled")?.as_bool() };
    if enabled == Some(false) {
        return Err(BrokerError::PrfUnsupported);
    }
    Ok((raw_id(&cred)?, prf_first(&ext)?))
}

/// Ask the user to touch/verify a passkey and evaluate the PRF on `prf_salt`.
/// Returns `(credential_id_actually_used, prf_output)`.
pub async fn prf_get(
    allow: &[Vec<u8>],
    prf_salt: &[u8; 32],
) -> Result<(Vec<u8>, Prf), BrokerError> {
    let creds = credentials()?;
    let challenge = vault::random_bytes::<32>()?;

    let allow_list = Array::new();
    for id in allow {
        let d = Object::new();
        set(&d, "type", "public-key")?;
        set(&d, "id", js_bytes(id))?;
        allow_list.push(&d);
    }

    let public_key = Object::new();
    set(&public_key, "challenge", js_bytes(&challenge))?;
    set(&public_key, "allowCredentials", allow_list)?;
    set(&public_key, "userVerification", "required")?;
    set(&public_key, "timeout", TIMEOUT_MS)?;
    set(&public_key, "extensions", prf_extension(prf_salt)?)?;

    let options = Object::new();
    set(&options, "publicKey", public_key)?;

    let cred = invoke(&creds, "get", &options).await?;
    let ext = extension_results(&cred)?;
    match prf_first(&ext)? {
        Some(prf) => Ok((raw_id(&cred)?, prf)),
        None => Err(BrokerError::PrfMissing(format!("get: {}", describe_missing_prf(&cred, &ext)))),
    }
}

/// Structure only (which fields exist), never any secret bytes.
fn describe_missing_prf(cred: &JsValue, ext: &JsValue) -> String {
    let has = |v: &JsValue, k: &str| get(v, k).map(|x| !absent(&x)).unwrap_or(false);
    let attachment = get(cred, "authenticatorAttachment")
        .ok()
        .and_then(|v| v.as_string())
        .unwrap_or_else(|| "unknown".into());
    let prf = get(ext, "prf").unwrap_or(JsValue::UNDEFINED);
    let has_prf = !absent(&prf);
    let enabled = if has_prf {
        get(&prf, "enabled")
            .ok()
            .and_then(|v| v.as_bool())
            .map_or("absent".to_owned(), |b| b.to_string())
    } else {
        "n/a".to_owned()
    };
    let has_results = has_prf && has(&prf, "results");
    let has_first = has_results
        && get(&prf, "results")
            .map(|r| has(&r, "first"))
            .unwrap_or(false);
    // WebAuthn authenticator data starts with the RP ID hash and one flags byte.
    let flags = get(cred, "response").ok()
        .and_then(|response| get(&response, "authenticatorData").ok())
        .and_then(|data| data.dyn_into::<js_sys::ArrayBuffer>().ok())
        .filter(|data| data.byte_length() >= 33)
        .map(|data| js_sys::Uint8Array::new(&data).get_index(32));
    let backup = flags.map(|value| format!(
        ", backupEligible={}, backupState={}", value & 0x08 != 0, value & 0x10 != 0
    )).unwrap_or_default();
    format!(
        "attachment={attachment}, ext.prf={has_prf}, prf.enabled={enabled}, \
         prf.results={has_results}, results.first={has_first}{backup}"
    )
}
