impl SessionClient {
    fn session_belongs_to_selected_server(&self, key: &str, native: &str) -> bool {
        let registry = self.registry.borrow();
        let row = &registry["sessions"][key];
        if let Some(scope) = row["gooseScope"].as_str().or(row["gooseEndpoint"].as_str()) {
            scope == self.remote_scope.borrow().as_str()
        } else {
            key == self.physical("goose", native)
        }
    }

    async fn manage_acp_servers(self: &Rc<Self>, mut params: Value) -> Result<Value, BrokerError> {
        let broker = self.broker()?;
        let mut catalog = broker.acp_servers()?;
        let action = params["action"].as_str().unwrap_or("list").to_owned();
        if action == "list" {
            return Ok(catalog.public());
        }
        if matches!(action.as_str(), "save" | "remove")
            && (!self.running.borrow().is_empty() || self.switching.get())
        {
            return Err(BrokerError::Agent("ui.acp.connection_busy".into()));
        }
        let id = params["id"].as_str().unwrap_or_default().to_owned();
        if id.is_empty()
            || id.len() > 64
            || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        {
            return Err(BrokerError::Agent("ui.acp.invalid_server".into()));
        }
        let index = catalog.servers.iter().position(|server| server.id == id);
        let previous_endpoint = catalog
            .selected()
            .map(|server| server.profile.endpoint.clone());
        let previous_selection = catalog.selected.clone();
        match action.as_str() {
            "select" if index.is_some() => catalog.selected.clone_from(&id),
            "remove" if index.is_some() => {
                catalog.servers.remove(index.unwrap());
                if catalog.selected == id {
                    catalog.selected = catalog
                        .servers
                        .first()
                        .map(|server| server.id.clone())
                        .unwrap_or_default();
                }
            }
            "save" => {
                let name = params["name"].as_str().unwrap_or_default().trim();
                if name.is_empty()
                    || name.chars().count() > 80
                    || name.chars().any(char::is_control)
                    || catalog.servers.iter().any(|server| {
                        server.id != id && server.name.to_lowercase() == name.to_lowercase()
                    })
                {
                    return Err(BrokerError::Agent("ui.acp.invalid_name".into()));
                }
                if index.is_none() && catalog.servers.len() >= 32 {
                    return Err(BrokerError::Agent("ui.acp.server_limit".into()));
                }
                let endpoint = params["endpoint"]
                    .as_str()
                    .unwrap_or_default()
                    .trim()
                    .to_owned();
                let cwd = params["cwd"].as_str().unwrap_or_default().trim().to_owned();
                if endpoint.is_empty() {
                    return Err(BrokerError::Agent("ui.acp.invalid_server".into()));
                }
                let old = index.map(|idx| &catalog.servers[idx]);
                // Preserve both old profiles if they shared an endpoint before the merge.
                if old.is_none_or(|server| server.profile.endpoint != endpoint)
                    && catalog
                        .servers
                        .iter()
                        .any(|server| server.profile.endpoint == endpoint)
                {
                    return Err(BrokerError::Agent("ui.acp.duplicate_endpoint".into()));
                }
                let name = name.to_owned();
                let mut secret = zeroize::Zeroizing::new(match params["secret"].take() {
                    Value::String(secret) => secret,
                    _ => String::new(),
                });
                if params["clearSecret"] == true {
                    secret.zeroize();
                } else if secret.is_empty() {
                    if let Some(old) = old.filter(|server| server.profile.endpoint == endpoint) {
                        secret = old.profile.secret.clone();
                    }
                }
                let mut profile = broker::RemoteGoose {
                    enabled: true,
                    connection: match params.get("connection") {
                        Some(value) => serde_json::from_value(value.clone())?,
                        None => old.map(|server| server.profile.connection).unwrap_or_default(),
                    },
                    endpoint,
                    cwd,
                    secret,
                };
                profile.validate()?;
                profile.enabled = params["resume"].as_bool().unwrap_or(true);
                let isolate = old.is_some_and(|server| server.isolate);
                let server = broker::AcpServer {
                    id: id.clone(),
                    name,
                    profile,
                    isolate,
                };
                if let Some(index) = index {
                    catalog.servers[index] = server;
                } else {
                    catalog.servers.push(server);
                }
                if catalog.selected.is_empty() {
                    catalog.selected.clone_from(&id);
                }
            }
            _ => return Err(BrokerError::Agent("ui.acp.invalid_server".into())),
        }
        let selection_changed = catalog.selected != previous_selection
            || catalog.selected().map(|server| &server.profile.endpoint)
                != previous_endpoint.as_ref();
        let reconnect = selection_changed || (catalog.selected == id && action != "remove");
        if reconnect
            && (self.connecting.get()
                || self.switching.get()
                || self
                    .running
                    .borrow()
                    .iter()
                    .any(|key| self.binding(key).0 == "goose")
                || self
                    .remote
                    .borrow()
                    .as_ref()
                    .is_some_and(|remote| remote.remote_busy.get()))
        {
            return Err(BrokerError::Agent("ui.acp.connection_busy".into()));
        }
        broker.save_acp_servers(&catalog)?;
        if reconnect {
            if selection_changed && self.is_remote() {
                let local = self.logical("local", &self.local.snapshot().active);
                *self.active.borrow_mut() = local.clone();
                self.registry.borrow_mut()["selectedSession"] = json!(local);
                self.persist()?;
            }
            if let Some(remote) = self.remote.borrow_mut().take() {
                remote.close();
            }
            *self.remote_scope.borrow_mut() = catalog
                .selected()
                .map(broker::AcpServer::scope)
                .unwrap_or_default();
            *self.problem.borrow_mut() = None;
            self.state();
            if catalog.selected().is_some() {
                // Preserve the saved selection if the server is unavailable. The snapshot reports
                // the connection error, and the user can retry without reentering credentials.
                let _ = self.reconnect_remote().await;
            }
        }
        Ok(catalog.public())
    }
}
