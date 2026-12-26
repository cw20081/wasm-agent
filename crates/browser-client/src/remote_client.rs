impl RuntimeClient {
    pub fn is_remote(&self) -> bool {
        self.remote_cwd.is_some()
    }
    async fn remote_rpc(&self, method: &str, params: Value) -> Result<Value, BrokerError> {
        if method.starts_with("_goose/") && !self.remote_is_goose.get() {
            return Err(BrokerError::Agent("This operation requires a Goose ACP agent".into()));
        }
        trace_rpc(method, "waiting");
        // Inference can legitimately take much longer than metadata requests.
        // Users can stop it explicitly through session/cancel.
        if method == "session/prompt" {
            let result = self.peer.request(method, params).await;
            trace_rpc(method, if result.is_ok() { "resolved" } else { "error" });
            return result.map_err(|e| BrokerError::Agent(format!("Remote {method}: {e}")));
        }
        let work = std::pin::pin!(self.peer.request(method, params));
        let seconds = if matches!(method, "session/load" | "session/new") {
            120
        } else {
            30
        };
        let deadline = std::pin::pin!(gloo_timers::future::TimeoutFuture::new(seconds * 1000));
        match futures::future::select(work, deadline).await {
            futures::future::Either::Left((result, _)) => {
                trace_rpc(method, if result.is_ok() { "resolved" } else { "error" });
                result.map_err(|e| BrokerError::Agent(format!("Remote {method}: {e}")))
            }
            futures::future::Either::Right(_) => {
                trace_rpc(method, "timeout");
                let detail = self.worker.diagnostics();
                trace_rpc("receive state", &detail);
                Err(BrokerError::Agent(format!(
                    "Remote {method}: timed out waiting for the ACP response after {seconds}s; HTTP 202 only acknowledges acceptance; {detail}"
                )))
            }
        }
    }
    fn can_delete_remote(&self) -> bool {
        self.remote_capabilities.borrow()["sessionCapabilities"]["delete"].is_object()
    }

    async fn recipe_library(&self, params: Value) -> Result<Value, BrokerError> {
        if self.remote_busy.replace(true) {
            return Err(BrokerError::Agent(
                "Remote session operation in progress".into(),
            ));
        }
        let _guard = RemoteGate(&self.remote_busy);
        let action = params["action"].as_str().unwrap_or_default();
        let id = params["id"]
            .as_str()
            .filter(|id| !id.is_empty() && id.len() <= 512);
        match action {
            "list" => self.remote_rpc("_goose/unstable/recipes/list", json!({})).await,
            "yaml" if params["recipe"].is_object() => self.remote_rpc("_goose/unstable/recipes/to-yaml", json!({"recipe":params["recipe"]})).await,
            "delete" if id.is_some() => self.remote_rpc("_goose/unstable/recipes/delete", json!({"id":id})).await,
            "shortcut" if id.is_some() => self.remote_rpc("_goose/unstable/recipes/slash-command", json!({"id":id,"slash_command":params["command"].as_str().filter(|s| !s.is_empty())})).await,
            "save" => {
                let content=params["content"].as_str().filter(|s| !s.is_empty() && s.len() <= 128 * 1024)
                    .ok_or_else(|| BrokerError::Agent("Recipe content must be 1–128 KiB".into()))?;
                let parsed=self.remote_rpc("_goose/unstable/recipes/parse",json!({"content":content})).await?;
                let recipe=parsed.get("recipe").filter(|v| v.is_object()).ok_or_else(|| BrokerError::Agent("Invalid remote recipe".into()))?;
                let scan=self.remote_rpc("_goose/unstable/recipes/scan",json!({"recipe":recipe})).await?;
                match scan["has_security_warnings"].as_bool() {
                    Some(true) if params["acceptWarnings"] != true => return Ok(json!({"requiresReview":true})),
                    Some(_) => (),
                    None => return Err(BrokerError::Agent("Invalid recipe scan response".into())),
                }
                let mut request=json!({"recipe":recipe});
                if let Some(id)=id { request["id"]=json!(id); }
                self.remote_rpc("_goose/unstable/recipes/save",request).await
            }
            _ => Err(BrokerError::Agent("Invalid remote recipe operation".into())),
        }
    }
    pub async fn refresh_remote_sessions(&self) -> Result<Value, BrokerError> {
        self.remote_session_page(true).await
    }
    pub async fn remote_session_page(&self, reset: bool) -> Result<Value, BrokerError> {
        if !self.remote_capabilities.borrow()["sessionCapabilities"]["list"].is_object()
            && !self.remote_is_goose.get()
        {
            return Ok(json!({"sessions":[]}));
        }
        if self.remote_catalog_loading.replace(true) {
            return Ok(json!({}));
        }
        struct Guard<'a>(&'a Cell<bool>);
        impl Drop for Guard<'_> {
            fn drop(&mut self) {
                self.0.set(false);
            }
        }
        let _guard = Guard(&self.remote_catalog_loading);
        self.emit(json!({"jsonrpc":"2.0","method":"_wasm_agent/state","params":self.snapshot()}));
        let cursor = if reset {
            None
        } else {
            self.remote_cursor.borrow().clone()
        };
        if !reset && cursor.is_none() {
            return Ok(json!({}));
        }
        let params = cursor
            .as_ref()
            .map(|v| json!({"cursor":v}))
            .unwrap_or(json!({}));
        let result = self.remote_rpc("session/list", params).await;
        self.remote_catalog_loading.set(false);
        let result = result?;
        let _: agent_wire::acp::ListSessionsResponse = serde_json::from_value(result.clone())
            .map_err(|e| BrokerError::Agent(format!("Invalid ACP session list: {e}")))?;
        let next = result["nextCursor"].as_str().map(str::to_owned);
        if reset {
            self.remote_cursors.borrow_mut().clear();
        }
        if let Some(next) = &next {
            if !self.remote_cursors.borrow_mut().insert(next.clone()) {
                return Err(BrokerError::Agent(
                    "Invalid ACP session pagination".into(),
                ));
            }
        }
        *self.remote_cursor.borrow_mut() = next;
        let active = self.state.borrow().active.clone();
        let incoming = crate::remote_state::session_rows(&result, &active);
        trace_rpc(
            "session/list",
            &format!("page received: {} rows", incoming.len()),
        );
        let mut state = self.state.borrow_mut();
        if reset {
            state.sessions.retain(|r| r.id == active);
        }
        for row in incoming {
            if let Some(old) = state.sessions.iter_mut().find(|r| r.id == row.id) {
                *old = row;
            } else {
                state.sessions.push(row);
            }
        }
        drop(state);
        self.emit(json!({"jsonrpc":"2.0","method":"_wasm_agent/state","params":self.snapshot()}));
        Ok(result)
    }
    async fn remote_session_info(&self, id: &str) -> Result<(), BrokerError> {
        let result = self
            .remote_rpc("_goose/unstable/session/info", json!({"sessionId":id}))
            .await?;
        let row =
            crate::remote_state::session_rows(&json!({"sessions":[result["session"].clone()]}), id)
                .into_iter()
                .next()
                .ok_or_else(|| BrokerError::Agent("Invalid Goose session metadata".into()))?;
        let mut state = self.state.borrow_mut();
        if let Some(old) = state.sessions.iter_mut().find(|r| r.id == id) {
            *old = row;
        } else {
            state.sessions.insert(0, row);
        }
        Ok(())
    }
    async fn request_remote(&self, method: &str, mut params: Value) -> Result<Value, BrokerError> {
        if method == "session/cancel" {
            self.peer.notify(method, params);
            return Ok(json!({}));
        }
        if self.remote_busy.replace(true) {
            return Err(BrokerError::Agent(
                "Remote session operation in progress".into(),
            ));
        }
        let _guard = RemoteGate(&self.remote_busy);
        if method == "session/load" {
            let id = params["sessionId"].as_str().unwrap_or("");
            if self.remote_capabilities.borrow()["loadSession"] != true {
                return Err(BrokerError::Agent("This agent does not support loading sessions".into()));
            }
            if self.remote_is_goose.get() && !self.state.borrow().sessions.iter().any(|r| r.id == id) {
                self.remote_session_info(id).await?;
            }
            if self.remote_is_goose.get() && params["_meta"]["replayTail"].is_null() {
                params["_meta"]["replayTail"] = json!(40);
            }
        }
        if method == "_wasm_agent/session/rename" {
            let title = params["title"].as_str().unwrap_or_default().trim();
            if title.is_empty() || title.chars().count() > 200 {
                return Err(BrokerError::Agent(
                    "Session title must contain 1–200 characters".into(),
                ));
            }
            let id = params["sessionId"].as_str().unwrap_or_default();
            let result = self
                .remote_rpc(
                    "_goose/unstable/session/rename",
                    json!({"sessionId":id,"title":title}),
                )
                .await?;
            if let Some(row) = self
                .state
                .borrow_mut()
                .sessions
                .iter_mut()
                .find(|row| row.id == id)
            {
                row.title = title.to_owned();
                row.untitled = false;
            }
            return Ok(result);
        }
        if method == "_wasm_agent/session/delete" {
            if !self.can_delete_remote() {
                return Err(BrokerError::Agent(
                    "This ACP agent did not advertise session deletion".into(),
                ));
            }
            let id = field(&params, "sessionId").map_err(|e| BrokerError::Agent(e.to_string()))?;
            let result = self
                .remote_rpc("session/delete", json!({"sessionId":id}))
                .await?;
            let mut state = self.state.borrow_mut();
            state.sessions.retain(|row| row.id != id);
            if state.active == id {
                state.active.clear();
                state.transcript.clear();
                state.details.clear();
                state.commands.clear();
            }
            return Ok(result);
        }
        let original = self.snapshot();
        match method {
            "session/list" => {
                if params.as_object().is_some_and(|p| p.is_empty()) {
                    return self.refresh_remote_sessions().await;
                }
                return self.remote_rpc(method, params).await;
            }
            "session/new" | "session/load" => {
                let cwd = if method=="session/load" {
                    original.sessions.iter().find(|s|Some(s.id.as_str())==params["sessionId"].as_str()).map(|s|s.cwd.clone()).filter(|s|!s.is_empty())
                } else {None}.or_else(||params["cwd"].as_str().filter(|cwd|*cwd!="/workspace"&&!cwd.is_empty()).map(str::to_owned))
                    .or_else(||self.remote_cwd.clone().filter(|s|!s.is_empty()))
                    .or_else(||original.sessions.iter().find(|s|!s.cwd.is_empty()).map(|s|s.cwd.clone()))
                    .ok_or_else(||BrokerError::Agent("No server workspace was returned. Select an existing session or enter its absolute path; /workspace is not assumed.".into()))?;
                params["cwd"] = json!(cwd);
                let broker = self
                    .host
                    .broker()
                    .map_err(|e| BrokerError::Agent(e.to_string()))?;
                let options = broker.remote_workspace_options(&self.remote_endpoint)?;
                let supported =
                    self.remote_capabilities.borrow()["mcpCapabilities"]["http"] == true;
                // Older agents must remain usable, but an explicit configuration must not be silently dropped.
                if !options.mcp.is_empty() && !supported {
                    return Err(BrokerError::Agent(
                        "This ACP agent did not advertise HTTP MCP support".into(),
                    ));
                }
                let mut mcp_servers = Vec::new();
                for server in options.mcp {
                    let headers = broker.mcp_headers(&server)?.into_iter()
                        .map(|(name, value)| agent_wire::acp::HttpHeader::new(name, value.as_str()))
                        .collect::<Vec<_>>();
                    if !headers.is_empty() && !self.remote_endpoint.starts_with("https://")
                        && !broker::is_proxy_scheme_url(&self.remote_endpoint) {
                        return Err(BrokerError::Agent("Authenticated remote MCP requires HTTPS for ACP".into()));
                    }
                    mcp_servers.push(agent_wire::acp::McpServer::Http(
                        agent_wire::acp::McpServerHttp::new(server.name, server.url).headers(headers)
                    ));
                }
                params["mcpServers"] = json!(mcp_servers);
                let mut state = self.state.borrow_mut();
                state.transcript.clear();
                state.details.clear();
                state.commands.clear();
                state.active = params["sessionId"].as_str().unwrap_or("").into();
            }
            "session/prompt" => {
                if params["sessionId"].as_str() != Some(original.active.as_str()) {
                    return Err(BrokerError::Agent(
                        "Load or create this ACP session before prompting".into(),
                    ));
                }
                let _: agent_wire::acp::PromptRequest = serde_json::from_value(params.clone())
                    .map_err(|e| BrokerError::Agent(format!("Invalid ACP prompt: {e}")))?;
                let capabilities = self.remote_capabilities.borrow();
                let prompt = &capabilities["promptCapabilities"];
                let unsupported =
                    params["prompt"].as_array().into_iter().flatten().any(|b| {
                        match b["type"].as_str() {
                            Some("image") => prompt["image"] != true,
                            Some("resource") => prompt["embeddedContext"] != true,
                            Some("audio") => prompt["audio"] != true,
                            _ => false,
                        }
                    });
                if unsupported {
                    return Err(BrokerError::Agent(
                        "Remote agent does not support this attachment type".into(),
                    ));
                }
                let text = params["prompt"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|p| p["text"].as_str())
                    .collect::<Vec<_>>()
                    .join("\n");
                let mut state = self.state.borrow_mut();
                let active = state.active.clone();
                if let Some(row) = state
                    .sessions
                    .iter_mut()
                    .find(|r| r.id == active && r.untitled)
                {
                    row.title = text.chars().take(80).collect();
                    row.untitled = false;
                }
                state.transcript.push((true, text));
            }
            "session/set_mode" => {
                if self.remote_is_goose.get() && params["modeId"] == "smart" {
                    params["modeId"] = json!("smart_approve");
                }
            }
            "session/set_model" | "session/set_config_option" => (),
            _ => {
                return Err(BrokerError::Agent(
                    "This operation is only available on the local Worker".into(),
                ));
            }
        }
        let result = self.remote_rpc(method, params.clone()).await;
        match result {
            Ok(result) => {
                {
                    let mut state = self.state.borrow_mut();
                    state.backend = "goose".into();
                    if matches!(method, "session/load" | "session/new") {
                        state.cwd = params["cwd"].as_str().unwrap_or("").into();
                    }
                    if let Some(id) = result["sessionId"].as_str() {
                        state.active = id.into();
                    }
                    if let Some(mode) = result["modes"]["currentModeId"].as_str() {
                        state.mode = mode.into();
                    }
                    if let Some(modes) = result["modes"]["availableModes"].as_array() {
                        state.modes = modes.clone();
                    }
                    if let Some(models) = result["models"].as_object() {
                        state.models = json!(models);
                    }
                    if method == "session/set_model" {
                        state.models["currentModelId"] = params["modelId"].clone();
                    }
                    if method == "session/set_mode" {
                        state.mode = params["modeId"].as_str().unwrap_or("").into();
                    }
                    state.warning = None;
                }
                if matches!(method, "session/new" | "session/load") {
                    let broker = self
                        .host
                        .broker()
                        .map_err(|e| BrokerError::Agent(e.to_string()))?;
                    let mut registry = broker.remote_registry()?;
                    let key =
                        serde_json::to_string(&json!([self.remote_endpoint, self.remote_cwd]))?;
                    registry["active"][key] = json!(self.snapshot().active);
                    broker.save_remote_registry(&registry)?;
                    if method == "session/new" {
                        let id = self.state.borrow().active.clone();
                        let cwd = self.state.borrow().cwd.clone();
                        let mut state = self.state.borrow_mut();
                        state.history_has_more = false;
                        state.history_limit = 40;
                        state.sessions.retain(|r| r.id != id);
                        state.sessions.insert(
                            0,
                            agent_wire::SessionRow {
                                backend: "goose".into(),
                                cwd,
                                id,
                                title: "".into(),
                                active: true,
                                untitled: true,
                            },
                        );
                    } else {
                        let mut state = self.state.borrow_mut();
                        state.history_limit =
                            params["_meta"]["replayTail"].as_u64().unwrap_or(40) as usize;
                        state.history_has_more =
                            result["_meta"]["replaySkipped"].as_u64().unwrap_or(0) > 0;
                    }
                }
                self.emit(
                    json!({"jsonrpc":"2.0","method":"_wasm_agent/state","params":self.snapshot()}),
                );
                Ok(result)
            }
            Err(e) => {
                // Prompt delivery may already have produced side effects: never silently retry.
                if method != "session/prompt" {
                    *self.state.borrow_mut() = original;
                }
                self.state.borrow_mut().warning = Some(e.to_string());
                Err(e)
            }
        }
    }
}
