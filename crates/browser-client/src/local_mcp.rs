// Browser Streamable HTTP transport. Each operation negotiates its own short-lived session.
struct McpExchange {
    url: String,
    abort: web_sys::AbortController,
    session: Option<String>,
    auth: Vec<(String, zeroize::Zeroizing<String>)>,
    version: String,
}
impl Drop for McpExchange {
    fn drop(&mut self) {
        self.abort.abort();
    }
}
impl McpExchange {
    async fn post(
        &mut self,
        id: Option<u8>,
        method: &str,
        params: Value,
    ) -> Result<Value, RpcError> {
        let mut frame = json!({"jsonrpc":"2.0","method":method,"params":params});
        if let Some(id) = id {
            frame["id"] = json!(id);
        }
        let response = self.fetch("POST", Some(frame.to_string())).await?;
        if !response.ok() {
            return Err(error(format!("MCP {method}: HTTP {}", response.status())));
        }
        if id.is_none() {
            return Ok(Value::Null);
        }
        if method == "initialize" {
            self.session = response.headers().get("Mcp-Session-Id").map_err(web_rpc)?;
        }
        let stream = response
            .body()
            .ok_or_else(|| error("MCP response body missing"))?;
        let reader: web_sys::ReadableStreamDefaultReader = stream.get_reader().unchecked_into();
        let sse = response
            .headers()
            .get("Content-Type")
            .map_err(web_rpc)?
            .unwrap_or_default()
            .starts_with("text/event-stream");
        let mut bytes = Vec::new();
        let mut parser = crate::sse::Parser::default();
        while let Ok(chunk) = wasm_bindgen_futures::JsFuture::from(reader.read()).await {
            let done = js_sys::Reflect::get(&chunk, &"done".into())
                .map_err(web_rpc)?
                .as_bool()
                .unwrap_or_default();
            if done {
                if !sse {
                    let frame = serde_json::from_slice(&bytes).map_err(error)?;
                    return mcp_result(frame, id);
                }
                break;
            }
            let part = js_sys::Uint8Array::new(
                &js_sys::Reflect::get(&chunk, &"value".into()).map_err(web_rpc)?,
            );
            let length = part.length() as usize;
            if bytes.len().saturating_add(length) > 1024 * 1024 {
                return Err(error("MCP response exceeds 1 MiB"));
            }
            bytes.extend(part.to_vec());
            if sse {
                let frames = parser.push(&bytes[bytes.len() - length..]).map_err(error)?;
                for frame in frames {
                    if frame["id"] == json!(id) {
                        let _ = reader.cancel();
                        return mcp_result(frame, id);
                    }
                }
            }
        }
        Err(error("No matching MCP response"))
    }

    async fn fetch(
        &self,
        method: &str,
        body: Option<String>,
    ) -> Result<web_sys::Response, RpcError> {
        broker::authorize_network(&self.url).await.map_err(error)?;
        let init = web_sys::RequestInit::new();
        init.set_method(method);
        init.set_signal(Some(&self.abort.signal()));
        init.set_credentials(web_sys::RequestCredentials::Omit);
        init.set_redirect(web_sys::RequestRedirect::Error);
        init.set_referrer_policy(web_sys::ReferrerPolicy::NoReferrer);
        if let Some(body) = body {
            init.set_body(&body.into());
        }
        let request = web_sys::Request::new_with_str_and_init(&self.url, &init).map_err(web_rpc)?;
        let headers = request.headers();
        for (name, value) in &self.auth {
            headers.set(name, value).map_err(|_| error("Invalid MCP credential header"))?;
        }
        headers
            .set("Accept", "application/json, text/event-stream")
            .map_err(web_rpc)?;
        headers
            .set("Content-Type", "application/json")
            .map_err(web_rpc)?;
        headers
            .set("MCP-Protocol-Version", &self.version)
            .map_err(web_rpc)?;
        if let Some(session) = &self.session {
            headers.set("Mcp-Session-Id", session).map_err(web_rpc)?;
        }
        let window = web_sys::window().ok_or_else(|| error("No window"))?;
        let value = wasm_bindgen_futures::JsFuture::from(window.fetch_with_request(&request))
            .await
            .map_err(web_rpc)?;
        value.dyn_into().map_err(web_rpc)
    }
}
fn web_rpc(error_value: JsValue) -> RpcError {
    error(BrokerError::from(error_value))
}
fn mcp_result(frame: Value, id: Option<u8>) -> Result<Value, RpcError> {
    if frame["jsonrpc"] != "2.0" || frame["id"] != json!(id) {
        return Err(error("Unmatched MCP RPC response"));
    }
    if frame["error"].is_object() {
        return Err(error(format!(
            "MCP rejected request ({})",
            frame["error"]["code"]
        )));
    }
    frame
        .get("result")
        .cloned()
        .ok_or_else(|| error("Invalid MCP RPC response"))
}
async fn local_mcp(broker: &Broker, p: Value) -> Result<Value, RpcError> {
    let name = field(&p, "server")?;
    let method = field(&p, "method")?;
    if !matches!(
        method.as_str(),
        "tools/list" | "tools/call" | "prompts/list" | "prompts/get"
    ) {
        return Err(RpcError::invalid("MCP method is not supported"));
    }
    let endpoint = broker
        .local_mcp()
        .map_err(error)?
        .into_iter()
        .find(|s| s.name == name)
        .ok_or_else(|| error("Unknown MCP server in Settings"))?;
    let auth = broker.mcp_headers(&endpoint).map_err(error)?;
    let mut exchange = McpExchange {
        auth,
        url: endpoint.url,
        abort: web_sys::AbortController::new().map_err(web_rpc)?,
        session: None,
        version: "2025-11-25".into(),
    };
    let run = async {
        let result = exchange.post(Some(1), "initialize", json!({
            "protocolVersion":exchange.version,"capabilities":{},"clientInfo":{"name":"wasm-agent","version":"0.1"}
        })).await?;
        let negotiated = result["protocolVersion"]
            .as_str()
            .filter(|v| matches!(*v, "2025-11-25" | "2025-06-18" | "2025-03-26"))
            .ok_or_else(|| error("Unsupported MCP version"))?;
        exchange.version = negotiated.into();
        exchange
            .post(None, "notifications/initialized", json!({}))
            .await?;
        let parameters = p
            .get("params")
            .filter(|p| p.is_object())
            .cloned()
            .unwrap_or_else(|| json!({}));
        let result = exchange.post(Some(2), &method, parameters).await;
        if exchange.session.is_some() {
            let _ = exchange.fetch("DELETE", None).await;
        }
        result
    };
    futures::pin_mut!(run);
    match futures::future::select(run, gloo_timers::future::TimeoutFuture::new(20_000)).await {
        futures::future::Either::Left((result, _)) => result,
        futures::future::Either::Right(_) => Err(error(
            "MCP operation timed out; check server state before retrying",
        )),
    }
}
