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

fn global_fetch(request: &Request) -> Result<Promise, BrokerError> {
    let global = js_sys::global();
    let fetch: Function = Reflect::get(&global, &"fetch".into())?.dyn_into()?;
    Ok(fetch.call1(&global, request)?.dyn_into()?)
}

pub async fn send(req: &llm::HttpRequest) -> Result<(u16, Vec<u8>), BrokerError> {
    send_method(req, "POST").await
}

pub(crate) async fn send_method(
    req: &llm::HttpRequest,
    method: &str,
) -> Result<(u16, Vec<u8>), BrokerError> {
    let abort = AbortController::new()?;
    let _guard = AbortOnDrop(Some(abort.clone()));
    authorize_network_method(&req.url, method).await?;
    let request = build(req, Some(&abort), method)?;
    let response: Response = timed(
        JsFuture::from(global_fetch(&request)?),
        Duration::from_secs(30),
        "連線",
    )
    .await??
    .dyn_into()
    .map_err(|_| BrokerError::Web("fetch did not return a Response".into()))?;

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
        let step = timed(JsFuture::from(promise), Duration::from_secs(60), "串流等待").await??;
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
    authorize_network_method(&req.url, "POST").await?;
    let request = build(req, Some(&abort), "POST")?;
    // Local CPU inference can prefill a long prompt before emitting headers.
    // Keep cancellation immediate and leave remote connection limits unchanged.
    let local = url::Url::parse(&req.url).ok().is_some_and(|url| match url.host() {
        Some(url::Host::Domain("localhost")) => true,
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        _ => false,
    });
    let response: Response = timed(
        JsFuture::from(global_fetch(&request)?),
        Duration::from_secs(if local { 180 } else { 30 }),
        "連線",
    )
    .await??
    .dyn_into()
    .map_err(|_| BrokerError::Web("fetch did not return a Response".into()))?;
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
