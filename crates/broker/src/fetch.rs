//! The one and only place that touches the network.
//!
//! A browser WASM module has no sockets; every HTTP request is a `fetch()`.
//! That means the API key *must* pass through the JS `Headers` object here.
//! Rust-side copies are zeroized on drop of `llm::HttpRequest`; the JS-side
//! string cannot be wiped (JS strings are immutable and GC-managed). Keep this
//! file tiny and auditable, and lock `connect-src` in your CSP to the provider.

use js_sys::{Function, Promise, Reflect, Uint8Array};
use wasm_bindgen::JsCast;
use wasm_bindgen::JsValue;
use wasm_bindgen_futures::JsFuture;
use web_sys::{
    AbortController, Headers, Request, RequestCache, RequestCredentials, RequestInit, RequestMode, RequestRedirect,
    Response,
};

use crate::error::BrokerError;
use crate::network::timed;
use std::time::Duration;

struct AbortOnDrop(Option<AbortController>);
impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        if let Some(abort) = &self.0 {
            abort.abort();
        }
    }
}

fn build(
    req: &llm::HttpRequest,
    abort: Option<&AbortController>,
    method: &str,
) -> Result<Request, BrokerError> {
    let headers = Headers::new()?;
    for h in &req.headers {
        headers.append(h.name, &h.value)?;
    }

    let init = RequestInit::new();
    init.set_method(method);
    init.set_mode(RequestMode::Cors);
    init.set_credentials(RequestCredentials::Omit); // never attach cookies
    init.set_cache(RequestCache::NoStore);
    init.set_redirect(RequestRedirect::Error);
    init.set_headers(&headers);
    if method != "GET" {
        init.set_body(&Uint8Array::from(req.body.as_slice()));
    }

    if let Some(a) = abort {
        init.set_signal(Some(&a.signal()));
    }
    Ok(Request::new_with_str_and_init(&req.url, &init)?)
}

pub async fn authorize_network(url: &str) -> Result<(), BrokerError> {
    authorize_network_method(url, "HTTP").await
}

/// Browsing-purpose counterpart of `authorize_network`: confirms (when not
/// already granted) that the agent may navigate this origin in the browser,
/// and records it in the browser-origin grant list. The two purposes are
/// separate grants; one never implies the other.
pub async fn authorize_browser_origin(url: &str) -> Result<(), BrokerError> {
    let global = js_sys::global();
    let function: Function = Reflect::get(&global, &"wasmAgentAuthorizeBrowserOrigin".into())?
        .dyn_into()
        .map_err(|_| BrokerError::Web("Browser authorization unavailable".into()))?;
    let promise: Promise = function.call1(&global, &url.into())?.dyn_into()?;
    JsFuture::from(promise).await?;
    Ok(())
}

/// Like `authorize_network`, but the grant confirmation names the method so
/// the user sees whether this origin will receive reads or writes.
pub async fn authorize_network_method(url: &str, method: &str) -> Result<(), BrokerError> {
    let global = js_sys::global();
    let function: Function = Reflect::get(&global, &"wasmAgentAuthorizeNetwork".into())?
        .dyn_into().map_err(|_| BrokerError::Web("Network authorization unavailable".into()))?;
    let promise: Promise = function
        .call2(&global, &url.into(), &method.into())?
        .dyn_into()?;
    JsFuture::from(promise).await?;
    Ok(())
}

/// Custom-scheme URLs (e.g. tail://) are carried by a registered
/// connection-proxy plugin; the JS host layer rewrites the scheme and
/// hands the plain HTTP request to that plugin. Reserved schemes keep
/// their existing handling and are never proxy-routed.
pub fn is_proxy_scheme_url(url: &str) -> bool {
    let Some((scheme, _)) = url.split_once("://") else { return false };
    let scheme = scheme.to_ascii_lowercase();
    !scheme.is_empty()
        && scheme.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
        && scheme.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
        && !matches!(
            scheme.as_str(),
            "http" | "https" | "ws" | "wss" | "file" | "data" | "blob" | "javascript"
                | "about" | "chrome" | "chrome-extension" | "moz-extension" | "view-source"
                | "ftp" | "mailto" | "tel" | "ssh" | "git"
        )
}

/// Route one request through the JS proxy-scheme layer. The destination
/// authorization card (scheme+host+plugin, credential warning) happens
/// there; redirects are not followed for provider/MCP traffic, matching
/// the direct path's redirect: Error policy.
async fn proxy_fetch(
    url: &str,
    method: &str,
    headers: &[(String, String)],
    body: &[u8],
    abort: &AbortController,
) -> Result<Response, BrokerError> {
    use base64::Engine;
    let global = js_sys::global();
    let function: Function = Reflect::get(&global, &"wasmAgentProxyFetch".into())?
        .dyn_into()
        .map_err(|_| BrokerError::Web("Proxy scheme routing unavailable".into()))?;
    let request = js_sys::Object::new();
    Reflect::set(&request, &"url".into(), &url.into())?;
    Reflect::set(&request, &"method".into(), &method.into())?;
    let pairs = js_sys::Array::new();
    for (name, value) in headers {
        let pair = js_sys::Array::new();
        pair.push(&name.as_str().into());
        pair.push(&value.as_str().into());
        pairs.push(&pair);
    }
    Reflect::set(&request, &"headers".into(), &pairs)?;
    if !body.is_empty() {
        Reflect::set(
            &request,
            &"bodyB64".into(),
            &base64::engine::general_purpose::STANDARD.encode(body).into(),
        )?;
    }
    Reflect::set(&request, &"followRedirects".into(), &false.into())?;
    let promise: Promise = function
        .call2(&global, &request, &abort.signal())?
        .dyn_into()?;
    let response: Response = timed(JsFuture::from(promise), Duration::from_secs(180), "連線")
        .await??
        .dyn_into()
        .map_err(|_| BrokerError::Web("proxy fetch did not return a Response".into()))?;
    Ok(response)
}

fn global_fetch(request: &Request) -> Result<Promise, BrokerError> {
    let global = js_sys::global();
    let fetch: Function = Reflect::get(&global, &"fetch".into())?.dyn_into()?;
    Ok(fetch.call1(&global, request)?.dyn_into()?)
}

// Long CPU prefills can delay both HTTP headers and the first SSE chunk.
fn inference_timeout(target: &str, remote_seconds: u64) -> Duration {
    let local = url::Url::parse(target).is_ok_and(|url| match url.host() {
        Some(url::Host::Domain("localhost")) => true,
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        _ => false,
    });
    Duration::from_secs(if local { 300 } else { remote_seconds })
}

pub async fn send(req: &llm::HttpRequest) -> Result<(u16, Vec<u8>), BrokerError> {
    send_method(req, "POST").await
}

pub(crate) async fn send_method(
    req: &llm::HttpRequest,
    method: &str,
) -> Result<(u16, Vec<u8>), BrokerError> {
    send_timed(req, method, Duration::from_secs(30)).await
}

async fn send_timed(
    req: &llm::HttpRequest,
    method: &str,
    timeout: Duration,
) -> Result<(u16, Vec<u8>), BrokerError> {
    let abort = AbortController::new()?;
    let _guard = AbortOnDrop(Some(abort.clone()));
    let response: Response = if is_proxy_scheme_url(&req.url) {
        let headers: Vec<(String, String)> =
            req.headers.iter().map(|h| (h.name.to_string(), h.value.clone())).collect();
        proxy_fetch(&req.url, method, &headers, &req.body, &abort).await?
    } else {
        authorize_network_method(&req.url, method).await?;
        let request = build(req, Some(&abort), method)?;
        timed(
            JsFuture::from(global_fetch(&request)?),
            timeout,
            "連線",
        )
        .await??
        .dyn_into()
        .map_err(|_| BrokerError::Web("fetch did not return a Response".into()))?
    };

    let status = response.status();
    let buf = timed(
        JsFuture::from(response.array_buffer()?),
        Duration::from_secs(60),
        "回應",
    )
    .await??;
    Ok((status, Uint8Array::new(&buf).to_vec()))
}

/// An open response body, read chunk by chunk. Dropping it aborts the request, which is how a
/// cancelled turn stops the download (and the provider stops generating).
pub struct ByteStream {
    reader: JsValue,
    abort: AbortController,
    plan_monitor: Option<llm::sse::PlanMonitor>,
    bridge_cancel: Option<Function>,
    idle_budget: Duration,
    pub(crate) key_budget: Option<crate::budget::KeyBudget>,
}

impl ByteStream {
    /// Next chunk of the body; `Ok(None)` at the end of the stream.
    pub async fn next_chunk(&mut self) -> Result<Option<Vec<u8>>, BrokerError> {
        let read: Function = Reflect::get(&self.reader, &JsValue::from_str("read"))?
            .dyn_into()
            .map_err(|_| BrokerError::Web("stream reader has no read()".into()))?;
        let promise: Promise = read
            .call0(&self.reader)?
            .dyn_into()
            .map_err(|_| BrokerError::Web("read() did not return a Promise".into()))?;
        let step = timed(JsFuture::from(promise), self.idle_budget, "串流等待").await??;
        if Reflect::get(&step, &JsValue::from_str("done"))?
            .as_bool()
            .unwrap_or(true)
        {
            if let Some(monitor) = &mut self.plan_monitor {
                monitor.finish().map_err(|e| BrokerError::Web(e.into()))?;
            }
            return Ok(None);
        }
        let value = Reflect::get(&step, &JsValue::from_str("value"))?;
        let bytes = Uint8Array::new(&value).to_vec();
        if let Some(monitor) = &mut self.plan_monitor {
            monitor
                .push(&bytes)
                .map_err(|e| BrokerError::Web(e.into()))?;
        }
        Ok(Some(bytes))
    }
}

impl Drop for ByteStream {
    fn drop(&mut self) {
        self.abort.abort();
        if let Some(cancel) = &self.bridge_cancel {
            let _ = cancel.call0(&JsValue::NULL);
        }
    }
}

/// POST and return the response without waiting for the body. A non-2xx status is read in full
/// and returned as `Err((status, body))` so the caller can turn it into a provider error.
pub async fn open_stream(
    req: &llm::HttpRequest,
) -> Result<Result<ByteStream, (u16, Vec<u8>, Option<u64>)>, BrokerError> {
    let abort = AbortController::new()?;
    let mut guard = AbortOnDrop(Some(abort.clone()));
    let response: Response = if is_proxy_scheme_url(&req.url) {
        let headers: Vec<(String, String)> =
            req.headers.iter().map(|h| (h.name.to_string(), h.value.clone())).collect();
        proxy_fetch(&req.url, "POST", &headers, &req.body, &abort).await?
    } else {
        authorize_network_method(&req.url, "POST").await?;
        let request = build(req, Some(&abort), "POST")?;
        // Local CPU inference can prefill a long prompt before emitting
        // headers; remote connection limits stay unchanged.
        timed(
            JsFuture::from(global_fetch(&request)?),
            inference_timeout(&req.url, 30),
            "連線",
        )
        .await??
        .dyn_into()
        .map_err(|_| BrokerError::Web("fetch did not return a Response".into()))?
    };
    let status = response.status();
    if !(200..300).contains(&status) {
        let buf = timed(
            JsFuture::from(response.array_buffer()?),
            Duration::from_secs(60),
            "回應",
        )
        .await??;
        let retry = response.headers().get("retry-after")?.and_then(|v| {
            if let Ok(seconds) = v.parse::<u64>() {
                Some(seconds.saturating_mul(1000))
            } else {
                let ms = js_sys::Date::parse(&v) - js_sys::Date::now();
                ms.is_finite().then(|| ms.max(0.0) as u64)
            }
        });
        return Ok(Err((status, Uint8Array::new(&buf).to_vec(), retry)));
    }
    let body = Reflect::get(&response, &JsValue::from_str("body"))?;
    if body.is_null() || body.is_undefined() {
        return Err(BrokerError::Web("response has no body to stream".into()));
    }
    let get_reader: Function = Reflect::get(&body, &JsValue::from_str("getReader"))?
        .dyn_into()
        .map_err(|_| BrokerError::Web("body.getReader is missing".into()))?;
    let reader = get_reader.call0(&body)?;
    guard.0 = None; // ByteStream now owns cancellation for the response body.
    Ok(Ok(ByteStream {
        reader,
        abort,
        plan_monitor: None,
        bridge_cancel: None,
        // Internal-scheme providers are local plugins that may cold-load
        // a model and prefill a full agent prompt on CPU before the first
        // token (measured over 300s for a 1.5B model); remote streams
        // keep 60s idle.
        idle_budget: if is_proxy_scheme_url(&req.url) {
            Duration::from_secs(1800)
        } else {
            inference_timeout(&req.url, 60)
        },
        key_budget: crate::budget::KeyBudget::from_headers(&response.headers()),
    }))
}

impl ByteStream {
    #[cfg(target_arch = "wasm32")]
    pub(crate) fn from_bridge(value: JsValue) -> Result<Self, BrokerError> {
        Ok(Self {
            reader: Reflect::get(&value, &"reader".into())?,
            abort: AbortController::new()?,
            plan_monitor: None,
            key_budget: None,
            bridge_cancel: Some(Reflect::get(&value, &"cancel".into())?.dyn_into()?),
            idle_budget: Duration::from_secs(60),
        })
    }
    pub(crate) fn require_plan_completion(mut self) -> Self {
        self.plan_monitor = Some(llm::sse::PlanMonitor::default());
        self
    }
}

#[cfg(target_arch = "wasm32")]
pub async fn rpc_fetch(
    transport: crate::RpcConnection,
    request: &web_sys::Request,
    signal: &web_sys::AbortSignal,
) -> Result<Response, BrokerError> {
    if is_proxy_scheme_url(&request.url()) {
        if signal.aborted() {
            return Err(BrokerError::Cancelled);
        }
        let abort = AbortController::new()?;
        let on_abort = {
            let abort = abort.clone();
            wasm_bindgen::closure::Closure::once_into_js(move || abort.abort())
        };
        signal.add_event_listener_with_callback("abort", on_abort.unchecked_ref())?;
        let mut headers = Vec::new();
        let iterator = js_sys::try_iter(&request.headers())?
            .ok_or_else(|| BrokerError::Web("request headers are not iterable".into()))?;
        for pair in iterator {
            let pair = js_sys::Array::from(&pair?);
            headers.push((
                pair.get(0).as_string().unwrap_or_default(),
                pair.get(1).as_string().unwrap_or_default(),
            ));
        }
        let body = if request.method() == "GET" || request.method() == "HEAD" {
            Vec::new()
        } else {
            let buf = JsFuture::from(request.clone()?.array_buffer()?).await?;
            Uint8Array::new(&buf).to_vec()
        };
        return proxy_fetch(&request.url(), &request.method(), &headers, &body, &abort).await;
    }
    authorize_network_method(&request.url(), &request.method()).await?;
    if signal.aborted() {
        return Err(BrokerError::Cancelled);
    }
    let window = web_sys::window().ok_or_else(|| BrokerError::Web("No window".into()))?;
    let id = match transport {
        crate::RpcConnection::Direct => {
            return Ok(JsFuture::from(window.fetch_with_request(request)).await?.dyn_into()?);
        }
        crate::RpcConnection::Extension => "auto",
        crate::RpcConnection::Userscript => "userscript",
    };
    let bridge = js_sys::Reflect::get(window.as_ref(), &"wasmAgentRpcFetch".into())?
        .dyn_into::<js_sys::Function>()?;
    let response = bridge.call3(window.as_ref(), &id.into(), request.as_ref(), signal.as_ref())?
        .dyn_into::<js_sys::Promise>()?;
    Ok(JsFuture::from(response).await?.dyn_into()?)
}

// Speech is a binary transport. The existing companion RPC serializes
// request.text(), so it must not be used for WAV or synthesized audio.
#[cfg(target_arch = "wasm32")]
pub(crate) fn dispatch_voice(
    lane: crate::voice::Lane,
    config: &crate::voice::Config,
    secret: Option<&[u8]>,
    payload: &JsValue,
    language: &str,
    signal: &web_sys::AbortSignal,
    current: &Function,
) -> Result<Promise, BrokerError> {
    use crate::voice::Lane;
    let invalid = || BrokerError::Agent("Invalid speech request".into());
    if signal.aborted() {
        return Err(BrokerError::Cancelled);
    }
    if language.len() > 64
        || !language
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    {
        return Err(invalid());
    }
    let headers = Headers::new()?;
    let body: JsValue = match lane {
        Lane::Stt => {
            let blob = payload.dyn_ref::<web_sys::Blob>().ok_or_else(invalid)?;
            if blob.type_() != "audio/wav" || !(1.0..=8_388_608.0).contains(&blob.size()) {
                return Err(invalid());
            }
            let form = web_sys::FormData::new()?;
            form.append_with_blob_and_filename("file", blob, "speech.wav")?;
            form.append_with_str("model", &config.model)?;
            form.append_with_str("response_format", "json")?;
            if let Some(lang) = language.split('-').next().filter(|s| !s.is_empty()) {
                form.append_with_str("language", &lang.to_ascii_lowercase())?;
            }
            headers.set("Accept", "application/json")?;
            form.into()
        }
        Lane::Tts => {
            let text = payload.as_string().ok_or_else(invalid)?;
            if text.trim().is_empty() || text.chars().take(4097).count() > 4096 {
                return Err(invalid());
            }
            headers.set("Content-Type", "application/json")?;
            headers.set("Accept", "audio/*")?;
            serde_json::json!({"model":config.model,"voice":config.voice,"input":text,"response_format":"mp3"}).to_string().into()
        }
    };
    if let Some(secret) = secret {
        let secret = std::str::from_utf8(secret).map_err(|_| invalid())?;
        let bearer = zeroize::Zeroizing::new(format!("Bearer {secret}"));
        headers.set("Authorization", &bearer)?;
    }
    let init = RequestInit::new();
    init.set_method("POST");
    init.set_mode(RequestMode::Cors);
    init.set_credentials(RequestCredentials::Omit);
    init.set_referrer_policy(web_sys::ReferrerPolicy::NoReferrer);
    init.set_cache(RequestCache::NoStore);
    init.set_redirect(RequestRedirect::Error);
    init.set_headers(&headers);
    init.set_body(&body);
    init.set_signal(Some(signal));
    let request = Request::new_with_str_and_init(&config.endpoint, &init)?;
    use crate::voice::Transport;
    match config.transport {
        Transport::Direct => global_fetch(&request),
        transport => {
            let id = if transport == Transport::Extension {
                "extension"
            } else {
                "userscript"
            };
            let global = js_sys::global();
            let invoke: Function =
                Reflect::get(&global, &"wasmAgentVoiceCompanionFetch".into())?.dyn_into()?;
            Ok(invoke
                .call4(&global, &id.into(), &request, signal, current)?
                .dyn_into()?)
        }
    }
}
