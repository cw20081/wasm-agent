impl SessionClient {
    pub async fn upload_remote(
        &self,
        session_id: &str,
        path: &str,
        bytes: &[u8],
    ) -> Result<String, BrokerError> {
        if self.closed.get()
            || self.active_id() != session_id
            || !self.is_remote()
            || self.is_running()
        {
            return Err(BrokerError::Agent(
                "Select an idle remote session before uploading".into(),
            ));
        }
        let checked = agent_wire::workspace_path(&format!("/workspace/{path}"))
            .map_err(|e| BrokerError::Agent(e.to_string()))?;
        if checked != path
            || path.is_empty()
            || path.len() > 500
            || path.chars().any(char::is_control)
            || bytes.len() > 16 * 1024 * 1024
        {
            return Err(BrokerError::Agent(
                "Invalid upload path or file exceeds 16 MiB".into(),
            ));
        }
        let current = self.current()?;
        let snapshot = current.view_snapshot();
        if snapshot.active != self.binding(session_id).1 || !snapshot.cwd.starts_with('/') {
            return Err(BrokerError::Agent(
                "Load the target session and its workspace before uploading".into(),
            ));
        }
        let broker = self.broker()?;
        let profile = broker.remote_goose()?;
        if profile.endpoint != current.remote_endpoint || profile.secret.is_empty() {
            return Err(BrokerError::Agent(
                "Reconnect the configured server before uploading".into(),
            ));
        }
        let options = broker.remote_workspace_options(&profile.endpoint)?;
        if options.files_route.is_empty() {
            return Err(BrokerError::Agent(
                "Configure the remote file companion in Settings".into(),
            ));
        }
        let url = web_sys::Url::new_with_base(&options.files_route, &profile.endpoint)?;
        let encode = |s| {
            js_sys::encode_uri_component(s)
                .as_string()
                .unwrap_or_default()
        };
        url.set_search(&format!(
            "?cwd={}&path={}",
            encode(&snapshot.cwd),
            encode(path)
        ));
        let data = js_sys::Uint8Array::from(bytes);
        let init = web_sys::RequestInit::new();
        init.set_method("POST");
        init.set_body(&data);
        init.set_credentials(web_sys::RequestCredentials::Omit);
        init.set_redirect(web_sys::RequestRedirect::Error);
        init.set_referrer_policy(web_sys::ReferrerPolicy::NoReferrer);
        let controller = web_sys::AbortController::new()?;
        init.set_signal(Some(&controller.signal()));
        let request = web_sys::Request::new_with_str_and_init(&url.href(), &init)?;
        let auth_header = if profile.secret.starts_with("Bearer ") { "Authorization" } else { "X-Secret-Key" };
        request.headers().set(auth_header, &profile.secret)?;
        request
            .headers()
            .set("Content-Type", "application/octet-stream")?;
        let window = web_sys::window().ok_or_else(|| BrokerError::Web("no Window".into()))?;
        let transfer = wasm_bindgen_futures::JsFuture::from(window.fetch_with_request(&request));
        let deadline = gloo_timers::future::TimeoutFuture::new(30_000);
        let response: web_sys::Response = match futures::future::select(transfer, deadline).await {
            futures::future::Either::Left((result, _)) => result?.dyn_into()?,
            futures::future::Either::Right(_) => {
                controller.abort();
                return Err(BrokerError::Agent(
                    "Upload timed out. Check the server before retrying.".into(),
                ));
            }
        };
        let expected = format!("{}/{}", snapshot.cwd.trim_end_matches('/'), path);
        if response.status() != 201 {
            return Err(BrokerError::Agent(format!(
                "Remote upload HTTP {}. Verify the route, workspace and destination name.",
                response.status()
            )));
        }
        let body = wasm_bindgen_futures::JsFuture::from(response.text()?).await?;
        let body: Value = serde_json::from_str(&body.as_string().unwrap_or_default())?;
        if body["path"].as_str() != Some(expected.as_str()) {
            return Err(BrokerError::Agent(
                "Unexpected upload acknowledgement; check the server before retrying".into(),
            ));
        }
        Ok(expected)
    }
}

impl RuntimeClient {
    async fn remote_skills(&self, native: &str, p: Value) -> Result<Value, BrokerError> {
        if self.remote_busy.replace(true) {
            return Err(BrokerError::Agent(
                "Remote session operation in progress".into(),
            ));
        }
        let _guard = RemoteGate(&self.remote_busy);
        let current = self.view_snapshot();
        if current.active != native || !current.cwd.starts_with('/') {
            return Err(BrokerError::Agent(
                "Select a remote session before managing its skills".into(),
            ));
        }
        let cwd = current.cwd.trim_end_matches('/');
        let list = json!({"type":"skill","projectDir":current.cwd,"includeProjectSources":true});
        let action = p["action"].as_str().unwrap_or_default();
        if action == "list" {
            let mut result = self.remote_rpc("_goose/unstable/sources/list", list).await?;
            // Built-in skills are a separate source type in stock Goose.
            if let Ok(builtins) = self.remote_rpc("_goose/unstable/sources/list", json!({"type":"builtinSkill"})).await {
                if let (Some(entries), Some(extra)) = (result["sources"].as_array_mut(), builtins["sources"].as_array()) {
                    for entry in extra { if !entries.iter().any(|item| item["path"] == entry["path"]) { entries.push(entry.clone()); } }
                }
            }
            return Ok(result);
        }

        let name = p["name"].as_str().unwrap_or_default().trim();
        let desc = p["description"].as_str().unwrap_or_default();
        let content = p["content"].as_str().unwrap_or_default();
        if matches!(action, "create" | "update")
            && (name.is_empty()
                || name.len() > 64
                || !name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
                || desc.trim().is_empty()
                || desc.len() > 1024
                || content.len() > 128 * 1024)
        {
            return Err(BrokerError::Agent(
                "Invalid skill name, description or content (128 KiB limit)".into(),
            ));
        }
        if action == "create" {
            return self
                .remote_rpc(
                    "_goose/unstable/sources/create",
                    json!({
                        "type":"skill","name":name,"description":desc,"content":content,
                        "target":{"scope":"projectDir","projectDir":current.cwd}
                    }),
                )
                .await;
        }
        if !matches!(action, "update" | "delete") {
            return Err(BrokerError::Agent("Invalid remote skill operation".into()));
        }
        let path = p["path"].as_str().unwrap_or_default();
        let known_path = [".agents/skills", ".goose/skills", ".claude/skills"]
            .iter()
            .any(|dir| {
                path.strip_prefix(&format!("{cwd}/{dir}/"))
                    .is_some_and(|name| {
                        !name.is_empty() && !name.contains('/') && !matches!(name, "." | "..")
                    })
            });
        let known = known_path
            && self
                .remote_rpc("_goose/unstable/sources/list", list)
                .await?["sources"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|entry| {
                    entry["path"] == path && entry["global"] == false && entry["writable"] == true
                });
        if !known {
            return Err(BrokerError::Agent(
                "Skill is not writable in this session's project".into(),
            ));
        }
        if action == "delete" {
            self.remote_rpc(
                "_goose/unstable/sources/delete",
                json!({"type":"skill","path":path}),
            )
            .await
        } else {
            self.remote_rpc("_goose/unstable/sources/update",json!({"type":"skill","path":path,"name":name,"description":desc,"content":content})).await
        }
    }
}
