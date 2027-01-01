// One unlocked workspace, two concurrent execution backends, stable logical sessions.
// Runtime clients remain independent; switching a view does not dispose either connection.
pub struct SessionClient {
    local: Rc<RuntimeClient>,
    remote: RefCell<Option<Rc<RuntimeClient>>>,
    remote_scope: RefCell<String>,
    active: RefCell<String>,
    registry: RefCell<Value>,
    listeners: RefCell<Vec<EventListener>>,
    running: RefCell<std::collections::HashSet<String>>,
    problem: RefCell<Option<String>>,
    closed: Cell<bool>,
    connecting: Cell<bool>,
    connection_waiters: RefCell<Vec<oneshot::Sender<Result<(), String>>>>,
    switching: Cell<bool>,
    handoffs: RefCell<HashMap<String, String>>,
    stopped: RefCell<std::collections::HashSet<String>>,
}
impl SessionClient {
    pub async fn connect(broker: Arc<Broker>) -> Result<Rc<Self>, BrokerError> {
        let local = RuntimeClient::connect_local(broker.clone()).await?;
        let client = Rc::new(Self {
            active: RefCell::new(format!("local:{}", local.snapshot().active)),
            registry: RefCell::new(broker.remote_registry()?),
            local,
            remote: RefCell::new(None),
            remote_scope: RefCell::new(broker.acp_servers()?.selected().map(broker::AcpServer::scope).unwrap_or_default()),
            listeners: RefCell::new(vec![]),
            running: RefCell::new(Default::default()),
            problem: RefCell::new(None),
            closed: Cell::new(false),
            connecting: Cell::new(false),
            connection_waiters: RefCell::new(vec![]),
            switching: Cell::new(false),
            handoffs: RefCell::new(HashMap::new()),
            stopped: RefCell::new(Default::default()),
        });
        *client.local.host.session_client.borrow_mut() = Rc::downgrade(&client);
        let local_key = client.logical("local", &client.local.snapshot().active);
        let saved = client.registry.borrow()["selectedSession"]
            .as_str()
            .map(str::to_owned);
        *client.active.borrow_mut() = saved.unwrap_or(local_key.clone());
        let (backend, native) = client.binding(&client.active_id());
        if backend == "goose"
            && (!broker.remote_goose()?.enabled || !client.session_belongs_to_selected_server(&client.active_id(), &native))
        {
            *client.active.borrow_mut() = local_key.clone();
        }
        if client.binding(&client.active.borrow()).0 == "local" {
            let (_, native) = client.binding(&client.active.borrow());
            let snapshot = client.local.snapshot();
            if !snapshot.sessions.iter().any(|session| session.id == native) {
                // A previously selected session may have been deleted before its
                // replacement was saved. Never let that stale selection block unlock.
                *client.active.borrow_mut() = local_key.clone();
                client.registry.borrow_mut()["selectedSession"] = json!(local_key);
                client.persist()?;
            } else if native != snapshot.active {
                client
                    .local
                    .request(
                        "session/load",
                        json!({"sessionId":native,"cwd":"/workspace","mcpServers":[]}),
                    )
                    .await?;
            }
        }
        client.attach("local", &client.local);
        let weak = Rc::downgrade(&client);
        wasm_bindgen_futures::spawn_local(async move {
            loop {
                gloo_timers::future::TimeoutFuture::new(2500).await;
                let Some(client) = weak.upgrade() else { break };
                if client.closed.get() { break; }
                let active = client.active_id();
                if !client.is_remote() && client.running.borrow().is_empty() && !client.switching.get() {
                    let native = client.binding(&active).1;
                    let _ = client.reconcile_handoff(&native).await;
                }
            }
        });
        let remote_profile = broker.remote_goose()?;
        if !remote_profile.endpoint.is_empty() {
            let weak = Rc::downgrade(&client);
            wasm_bindgen_futures::spawn_local(async move {
                if let Some(c) = weak.upgrade() {
                    let _ = c.reconnect_remote().await;
                }
            });
        }
        Ok(client)
    }
    pub fn broker(&self) -> Result<Arc<Broker>, BrokerError> {
        self.local
            .host
            .broker()
            .map_err(|e| BrokerError::Agent(e.to_string()))
    }
    fn server_endpoint(&self) -> String {
        self.remote
            .borrow()
            .as_ref()
            .map(|c| c.remote_endpoint.clone())
            .or_else(|| self.broker().ok()?.remote_goose().ok().map(|p| p.endpoint))
            .unwrap_or_default()
    }
    fn physical(&self, backend: &str, id: &str) -> String {
        if backend == "goose" {
            let scope = self
                .remote_scope
                .borrow()
                .bytes()
                .map(|b| format!("{b:02x}"))
                .collect::<String>();
            format!("goose:{scope}:{id}")
        } else {
            format!("local:{id}")
        }
    }
    fn binding(&self, key: &str) -> (String, String) {
        let r = self.registry.borrow();
        let row = &r["sessions"][key];
        let backend = row["executor"]
            .as_str()
            .unwrap_or_else(|| key.split_once(':').map(|v| v.0).unwrap_or("local"));
        let id = row[backend].as_str().unwrap_or_else(|| {
            key.strip_prefix("goose:")
                .and_then(|v| v.split_once(':').map(|(_, id)| id))
                .unwrap_or_else(|| key.split_once(':').map(|v| v.1).unwrap_or(key))
        });
        (backend.into(), id.into())
    }
    fn logical(&self, backend: &str, id: &str) -> String {
        let physical = self.physical(backend, id);
        self.registry.borrow()["owners"][&physical]
            .as_str()
            .unwrap_or(&physical)
            .into()
    }
    fn runtime(&self, backend: &str) -> Result<Rc<RuntimeClient>, BrokerError> {
        if backend == "local" {
            Ok(self.local.clone())
        } else if backend == "goose" {
            self.remote.borrow().clone().ok_or_else(|| {
                BrokerError::Agent(
                    self.problem.borrow().clone().unwrap_or(
                        "Remote ACP is not connected; local sessions remain available".into(),
                    ),
                )
            })
        } else {
            Err(BrokerError::Agent("Unknown execution backend".into()))
        }
    }
    fn current(&self) -> Result<Rc<RuntimeClient>, BrokerError> {
        self.runtime(&self.binding(&self.active.borrow()).0)
    }
    fn persist(&self) -> Result<(), BrokerError> {
        self.broker()?.save_remote_registry(&self.registry.borrow())
    }
    fn bind(&self, key: &str, backend: &str, id: &str) -> Result<(), BrokerError> {
        {
            let mut r = self.registry.borrow_mut();
            r["sessions"][key][backend] = json!(id);
            r["sessions"][key]["executor"] = json!(backend);
            r["owners"][self.physical(backend, id)] = json!(key);
            if backend == "goose" {
                r["sessions"][key]["gooseEndpoint"] = json!(self.server_endpoint());
                r["sessions"][key]["gooseScope"] = json!(self.remote_scope.borrow().as_str());
            }
        }
        self.persist()
    }
    pub fn is_remote(&self) -> bool {
        self.binding(&self.active.borrow()).0 == "goose"
    }
    pub fn active_id(&self) -> String {
        self.active.borrow().clone()
    }
    pub fn is_running(&self) -> bool {
        self.running
            .borrow()
            .contains(self.active.borrow().as_str())
    }
    pub fn view_snapshot(&self) -> Snapshot {
        let key = self.active.borrow().clone();
        let (backend, _) = self.binding(&key);
        let mut state = self
            .runtime(&backend)
            .map(|c| c.view_snapshot())
            .unwrap_or_default();
        state.backend = backend;
        state.local_read_only = self.local.state.borrow().read_only;
        state.running = self.running.borrow().contains(&key);
        state.active = key;
        state.remote_connected = self
            .remote
            .borrow()
            .as_ref()
            .is_some_and(|c| !c.closed.get() && !c.peer.is_closed());
        if let Some(remote) = self.remote.borrow().as_ref() {
            state.remote_can_delete = state.remote_connected && remote.can_delete_remote();
            state.sessions_has_more = remote.remote_cursor.borrow().is_some();
            state.sessions_loading = remote.remote_catalog_loading.get();
        }
        state.sessions_loading |= self.connecting.get();
        if state.warning.is_none() {
            state.warning = self.problem.borrow().clone();
        }
        state
    }
    pub fn snapshot(&self) -> Snapshot {
        let mut state = self.view_snapshot();
        let key = state.active.clone();
        let mut rows = Vec::new();
        let mut seen = std::collections::HashSet::new();
        let remote = self.remote.borrow().clone();
        for (backend, client) in [("local", Some(self.local.clone())), ("goose", remote)] {
            let Some(client) = client else { continue };
            for mut row in client.snapshot().sessions {
                let logical = self.logical(backend, &row.id);
                let (selected, native) = self.binding(&logical);
                if selected != backend || native != row.id || !seen.insert(logical.clone()) {
                    continue;
                }
                row.id = logical.clone();
                row.active = logical == key;
                row.backend = backend.into();
                row.title = if backend == "goose" {
                    agent_wire::remote_title(&row.title).to_owned()
                } else {
                    self.registry.borrow()["sessions"][&logical]["title"]
                        .as_str()
                        .map(str::to_owned)
                        .unwrap_or(row.title)
                };
                rows.push(row);
            }
        }
        state.sessions = rows;
        state
    }
    pub fn subscribe(&self, f: EventListener) {
        self.listeners.borrow_mut().push(f);
    }
    fn emit(&self, v: Value) {
        for f in self.listeners.borrow().clone() {
            f(v.clone());
        }
    }
    fn state(&self) {
        self.emit(json!({"jsonrpc":"2.0","method":"_wasm_agent/state","params":self.snapshot()}));
    }
    fn attach(self: &Rc<Self>, backend: &'static str, client: &Rc<RuntimeClient>) {
        let weak = Rc::downgrade(self);
        client.subscribe(Rc::new(move |mut v| {
            if let Some(c) = weak.upgrade() {
                match v["method"].as_str() {
                    Some("_wasm_agent/state") => {
                        c.state();
                    }
                    Some("session/update") => {
                        let native = v["params"]["sessionId"].as_str().unwrap_or("");
                        let key = c.logical(backend, native);
                        if *c.active.borrow() == key && c.binding(&key).0 == backend {
                            v["params"]["sessionId"] = json!(key);
                            c.emit(v);
                        }
                    }
                    Some("session/request_permission") => {
                        if let Ok(id) = serde_json::from_value::<Id>(v["id"].clone()) {
                            v["id"] = json!(format!("{backend}:{}", id.key()));
                        }
                        let key =
                            c.logical(backend, v["params"]["sessionId"].as_str().unwrap_or(""));
                        v["params"]["sessionId"] = json!(key);
                        v["params"]["backend"] = json!(backend);
                        c.emit(v);
                    }
                    _ => c.emit(v),
                }
            }
        }));
    }
    async fn ensure_remote(self: &Rc<Self>) -> Result<(), BrokerError> {
        if self.connecting.get() {
            return self.reconnect_remote().await;
        }
        let ready = self
            .remote
            .borrow()
            .as_ref()
            .is_some_and(|c| !c.closed.get() && !c.peer.is_closed());
        if ready {
            Ok(())
        } else {
            self.reconnect_remote().await
        }
    }
    pub async fn reconnect_remote(self: &Rc<Self>) -> Result<(), BrokerError> {
        if self.closed.get() {
            return Err(BrokerError::Cancelled);
        }
        if self.connecting.replace(true) {
            let (tx, rx) = oneshot::channel();
            self.connection_waiters.borrow_mut().push(tx);
            return rx
                .await
                .unwrap_or(Err("Remote connection cancelled".into()))
                .map_err(BrokerError::Agent);
        }
        struct Attempt<'a>(&'a SessionClient);
        impl Drop for Attempt<'_> {
            fn drop(&mut self) {
                self.0.connecting.set(false);
                for tx in self.0.connection_waiters.borrow_mut().drain(..) {
                    let _ = tx.send(Err("Remote connection cancelled".into()));
                }
                if !self.0.closed.get() {
                    self.0.state();
                }
            }
        }
        let _attempt = Attempt(self);
        self.state();
        let result = self.reconnect_remote_inner().await;
        let outcome = result.as_ref().map(|_| ()).map_err(|e| e.to_string());
        for tx in self.connection_waiters.borrow_mut().drain(..) {
            let _ = tx.send(outcome.clone());
        }
        if let Err(e) = &result {
            if !self.closed.get() {
                *self.problem.borrow_mut() = Some(format!("Remote: {e}"));
                self.state();
            }
        }
        result
    }
    async fn reconnect_remote_inner(self: &Rc<Self>) -> Result<(), BrokerError> {
        if self
            .running
            .borrow()
            .iter()
            .any(|key| self.binding(key).0 == "goose")
        {
            return Err(BrokerError::Agent(
                "A server task is running; stop it before changing its connection".into(),
            ));
        }
        let catalog = self.broker()?.acp_servers()?;
        let selected = catalog.selected().ok_or_else(|| BrokerError::Agent("ui.acp.invalid_server".into()))?;
        let mut config = selected.profile.clone();
        config.enabled = true;
        config.validate()?;
        let (handle, registration) = futures::future::AbortHandle::new_pair();
        self.local
            .host
            .reads
            .borrow_mut()
            .insert("remote-connect".into(), handle);
        let result = futures::future::Abortable::new(
            RuntimeClient::connect_backend(self.broker()?, Some(config), false),
            registration,
        )
        .await
        .unwrap_or(Err(BrokerError::Cancelled));
        self.local.host.reads.borrow_mut().remove("remote-connect");
        if self.closed.get() {
            if let Ok(c) = result {
                c.close();
            }
            return Err(BrokerError::Cancelled);
        }
        match result {
            Ok(remote) => {
                *self.problem.borrow_mut() = None;
                let (backend, native) = self.binding(&self.active.borrow());
                *self.remote_scope.borrow_mut() = selected.scope();
                if remote.remote_capabilities.borrow()["loadSession"] == true
                    && backend == "goose"
                    && self.session_belongs_to_selected_server(&self.active_id(), &native)
                {
                    if let Err(error) = remote.request("session/load", json!({"sessionId":native})).await {
                        let local = self.logical("local", &self.local.snapshot().active);
                        *self.active.borrow_mut() = local.clone();
                        self.registry.borrow_mut()["selectedSession"] = json!(local);
                        self.persist()?;
                        *self.problem.borrow_mut() = Some(format!("ACP: {error}"));
                    }
                }
                self.attach("goose", &remote);
                if let Some(old) = self.remote.borrow_mut().replace(remote) {
                    old.close();
                }
                self.state();
                Ok(())
            }
            Err(e) => {
                *self.problem.borrow_mut() = Some(format!("Remote ACP: {e}"));
                self.state();
                Err(e)
            }
        }
    }
    pub fn remote_attachment(
        &self,
        session_id: &str,
        name: &str,
        mime: &str,
        bytes: &[u8],
    ) -> Result<Value, BrokerError> {
        if self.closed.get() || self.active_id() != session_id || !self.is_remote() {
            return Err(BrokerError::Agent(
                "Select the remote session before attaching files".into(),
            ));
        }
        let remote = self.current()?;
        let capabilities = remote.remote_capabilities.borrow();
        crate::attachments::attachment(&capabilities["promptCapabilities"], name, mime, bytes)
            .map_err(BrokerError::Agent)
    }
    async fn agent_remote_settings(self: &Rc<Self>, input: &Value) -> Result<Value, BrokerError> {
        if self.broker()?.remote_goose()?.endpoint.is_empty() {
            return Err(BrokerError::Agent("Enable Remote ACP before managing its settings".into()));
        }
        self.ensure_remote().await?;
        let remote = self.runtime("goose")?;
        let mut params = input["params"].as_object().cloned().map(Value::Object).unwrap_or_else(|| json!({}));
        params["action"] = input["action"].clone();
        let kind = input["kind"].as_str().unwrap_or_default();
        let action = input["action"].as_str().unwrap_or_default();
        match (kind, action) {
            ("connection","read") => {
                let state = remote.view_snapshot();
                Ok(json!({"sessionId":state.active,"cwd":state.cwd,"gooseExtensions":remote.remote_is_goose.get()}))
            }
            ("workspace", "read" | "mcp") => {
                let broker = self.broker()?;
                let profile = broker.remote_goose()?;
                if profile.endpoint != remote.remote_endpoint {
                    return Err(BrokerError::Agent("Remote ACP endpoint changed. Reconnect first.".into()));
                }
                let mut options = broker.remote_workspace_options(&profile.endpoint)?;
                let supported = remote.remote_capabilities.borrow()["mcpCapabilities"]["http"] == true;
                if action == "mcp" {
                    if !supported || params["previous"] != json!(options.mcp) {
                        return Err(BrokerError::Agent("Remote HTTP MCP is unavailable or its configuration changed".into()));
                    }
                    let next = serde_json::from_value::<Vec<broker::RemoteMcp>>(params["mcp"].clone())?;
                    check_authenticated_mcp(&options.mcp, &next)?;
                    options.mcp = next;
                    broker.save_remote_workspace_options(options)?;
                    return Ok(json!({"httpMcp":supported,"mcp":params["mcp"]}));
                }
                Ok(json!({"httpMcp":supported,"mcp":options.mcp}))
            }
            ("recipes","list" | "save" | "delete" | "shortcut") => {
                // A remote recipe scanner warning requires review from the settings UI.
                params["acceptWarnings"] = json!(false);
                remote.recipe_library(params).await
            }
            ("skills","list" | "create" | "update" | "delete") |
            ("extensions","list" | "add" | "remove") => {
                let native = params["sessionId"].as_str().filter(|id| !id.is_empty())
                    .ok_or_else(|| BrokerError::Agent("Open a remote session before editing its settings".into()))?.to_owned();
                if kind == "skills" {
                    remote.remote_skills(&native, params).await
                } else {
                    remote.remote_extensions(&native, params).await
                }
            }
            _ => Err(BrokerError::Agent("Invalid remote settings action".into())),
        }
    }
    pub async fn request(
        self: &Rc<Self>,
        method: &str,
        mut params: Value,
    ) -> Result<Value, BrokerError> {
        if self.closed.get() {
            return Err(BrokerError::Cancelled);
        }
        match method {
            "_wasm_agent/settings/system-one" if params["action"] == "test" => {
                let profile = params["profile"].as_str().ok_or_else(|| BrokerError::Agent("ui.system_one.invalid".into()))?;
                return self.broker()?.test_system_one(profile, params["model"].as_str().unwrap_or_default()).await;
            }
            "_wasm_agent/settings/system-one" => return self.broker()?.configure_system_one(&params),
            "_wasm_agent/settings/model-routes" => return self.broker()?.configure_model_routes(&params),
            "_wasm_agent/settings/acp-servers" => return self.manage_acp_servers(params).await,
            "_wasm_agent/settings/local-read-only" => {
                return self.local.request("_wasm_agent/read_only", params).await;
            }
            "_wasm_agent/settings/mcp" => {
                let broker = self.broker()?;
                if params["action"] == "save" {
                    if self
                        .running
                        .borrow()
                        .iter()
                        .any(|session| self.binding(session).0 == "local")
                    {
                        return Err(BrokerError::Agent(
                            "Stop the local session before changing MCP servers".into(),
                        ));
                    }
                    let rows = mcp_settings(&broker, &params, false)?;
                    let names = rows.as_array().into_iter().flatten().filter_map(|s| s["name"].as_str()).collect::<Vec<_>>();
                    self.local.notify("_wasm_agent/mcp_names", json!({"names":names}));
                    return Ok(rows);
                }
                return Ok(json!(broker.local_mcp()?));
            }
            "_wasm_agent/settings/mcp-test" => {
                let broker = self.broker()?;
                return local_mcp(
                    &broker,
                    json!({"server":params["server"], "method":"tools/list","params":{}}),
                )
                .await
                .map_err(|e| BrokerError::Agent(e.to_string()));
            }
            "_wasm_agent/settings/remote-skills" | "_wasm_agent/settings/remote-extensions" => {
                let id = params["sessionId"].as_str().unwrap_or_default().to_owned();
                if self.active_id() != id || !self.is_remote() {
                    return Err(BrokerError::Agent("Select a remote session first".into()));
                }
                let native = self.binding(&id).1;
                let remote = self.current()?;
                return if method.ends_with("extensions") {
                    remote.remote_extensions(&native, params).await
                } else {
                    remote.remote_skills(&native, params).await
                };
            }
            "_wasm_agent/settings/remote-recipes" => {
                self.ensure_remote().await?;
                let remote = self.runtime("goose")?;
                return remote.recipe_library(params).await;
            }
            "_wasm_agent/settings/remote-upload" => {
                let bytes: Vec<u8> = serde_json::from_value(params["bytes"].take())?;
                let session = params["sessionId"].as_str().unwrap_or_default();
                let path = params["path"].as_str().unwrap_or_default();
                if bytes.len() > 128 * 1024 {
                    return Err(BrokerError::Agent("ui.project_file_exceeds_128_kib.f42c1735".into()));
                }
                let path = self.upload_remote(session, path, &bytes).await?;
                return Ok(json!({"path":path}));
            }
            "_wasm_agent/background/sync" => {
                if !self.running.borrow().is_empty() || self.switching.get() {
                    return Err(BrokerError::Agent("ui.background.open_busy".into()));
                }
                self.switching.set(true);
                let result = async {
                    let rows = background_command(json!({"action":"list"})).await
                        .map_err(|error| BrokerError::Agent(error.to_string()))?;
                    let mut imported = 0;
                    for row in rows.as_array().into_iter().flatten() {
                        if row["source"] != "schedule" || !matches!(row["state"].as_str(), Some("completed" | "failed")) { continue; }
                        if let Some(id) = row["id"].as_str() {
                            let native = format!("background-{}", id.replace(':', "-"));
                            if !self.local.snapshot().sessions.iter().any(|session| session.id == native) {
                                self.background_session(id, &params).await?;
                                imported += 1;
                            }
                        }
                    }
                    Ok::<_, BrokerError>(imported)
                }.await;
                self.switching.set(false);
                let imported = result?;
                if imported > 0 { self.state(); }
                return Ok(json!({"imported":imported}));
            }
            "_wasm_agent/background/open" => {
                if !self.running.borrow().is_empty() || self.switching.get() {
                    return Err(BrokerError::Agent("ui.background.open_busy".into()));
                }
                let id = params["id"].as_str().filter(|id| {
                    let raw = id.strip_prefix("ext:").unwrap_or(id);
                    raw.len() == 36 && raw.bytes().enumerate().all(|(index, byte)| {
                        if matches!(index, 8 | 13 | 18 | 23) { byte == b'-' } else { byte.is_ascii_hexdigit() }
                    })
                }).ok_or_else(|| BrokerError::Agent("BG_INVALID".into()))?;
                self.switching.set(true);
                let result = async {
                    if params["original"]==true {
                        let receipt=background_command(json!({"action":"read","id":id})).await.map_err(|e|BrokerError::Agent(e.to_string()))?;
                        if let Some(source)=receipt["sourceSession"].as_str(){
                            let key=self.logical("local",source);
                            if self.binding(&key).0=="local"{return Ok(key)}
                        }
                    }
                    self.background_session(id,&params).await
                }.await;
                self.switching.set(false);
                let key = result?;
                let result = Box::pin(self.request("session/load", json!({"sessionId":key,"cwd":"/workspace","mcpServers":[]}))).await?;
                let (_, native) = self.binding(&key);
                let _ = self.reconcile_handoff(&native).await;
                self.state();
                return Ok(result);
            }
            "_wasm_agent/settings/background" => {
                if !matches!(params["action"].as_str(), Some("policy" | "list" | "read" | "remove" | "audit-list" | "audit-verify" | "revoke" | "schedule-remove" | "schedule-list" | "snooze" | "acknowledge")) {
                    return Err(BrokerError::Agent("BG_INVALID".into()));
                }
                return background_command(params).await.map_err(|e| BrokerError::Agent(e.to_string()));
            }
            "_wasm_agent/settings/remote" => {
                let broker = self.broker()?;
                let profile = broker.remote_goose()?;
                if params["action"] == "save" {
                    let patch = params["options"].as_object().ok_or_else(|| BrokerError::Agent("Invalid workspace options".into()))?;
                    let mut options = broker.remote_workspace_options(&profile.endpoint)?;
                    if let Some(mcp) = patch.get("mcp") {
                        options.mcp = serde_json::from_value(mcp.clone())?;
                    }
                    if let Some(route) = patch.get("files_route") {
                        options.files_route = serde_json::from_value(route.clone())?;
                    }
                    broker.save_remote_workspace_options(options)?;
                }
                let options = broker.remote_workspace_options(&profile.endpoint)?;
                let http = self
                    .remote
                    .borrow()
                    .as_ref()
                    .filter(|r| r.remote_endpoint == profile.endpoint)
                    .map(|r| r.remote_capabilities.borrow()["mcpCapabilities"]["http"] == true);
                return Ok(
                    json!({"options":options,"httpMcp":http,"configured":!profile.endpoint.is_empty()}),
                );
            }
            "_wasm_agent/settings/commands" => {
                if self.is_remote() {
                    let snapshot = self.view_snapshot();
                    let remote = self.current()?;
                    let commands = match remote.remote_rpc("_goose/unstable/slash-commands/list", json!({"sessionId":snapshot.active,"cwd":snapshot.cwd})).await {
                        Ok(result) => result["availableCommands"].as_array().cloned().unwrap_or(snapshot.commands),
                        Err(_) => snapshot.commands,
                    };
                    let commands = commands.into_iter().filter_map(|command| {
                        let name=command["name"].as_str()?.trim_start_matches('/');
                        Some(json!({"name":format!("/{name}"),"suffix":" ","description":command["description"]}))
                    }).collect::<Vec<_>>();
                    return Ok(json!(commands));
                }
                return self.local.request(method, params).await;
            }
            "_wasm_agent/settings/memory" if params["action"] == "recall" => {
                let mut result = self.local.request(method, params).await?;
                if let Some(rows) = result.as_array_mut() {
                    for row in rows {
                        if let Some(id) = row["session_id"].as_str() {
                            row["session_id"] = json!(self.logical("local", id));
                        }
                    }
                }
                return Ok(result);
            }
            "_wasm_agent/settings/workspace" | "_wasm_agent/settings/memory" | "_wasm_agent/settings/reviews" | "_wasm_agent/settings/optimize" => {
                return self.local.request(method, params).await;
            }
            "_wasm_agent/sessions/more" => {
                self.ensure_remote().await?;
                let remote = self.runtime("goose")?;
                let result = remote.remote_session_page(false).await;
                self.state();
                return result;
            }
            "_wasm_agent/history/more" => {
                let runtime = self.current()?;
                let state = runtime.view_snapshot();
                if !runtime.is_remote() || !state.history_has_more {
                    return Ok(json!({}));
                }
                let limit = state.history_limit.saturating_add(40);
                let result=runtime.request("session/load",json!({"sessionId":state.active,"cwd":state.cwd,"_meta":{"replayTail":limit}})).await;
                self.state();
                return result;
            }
            "_wasm_agent/server/connect" => {
                self.reconnect_remote().await?;
                return Ok(json!({}));
            }
            "session/list" => {
                if !self
                    .running
                    .borrow()
                    .iter()
                    .any(|k| self.binding(k).0 == "local")
                {
                    self.local.request("_wasm_agent/start", json!({})).await?;
                }
                let configured = self.broker()?.remote_goose()?;
                if !configured.endpoint.is_empty() {
                    self.ensure_remote().await?;
                }
                let remote = self.remote.borrow().clone();
                if let Some(remote) = remote {
                    remote.refresh_remote_sessions().await?;
                }
                self.state();
                return Ok(
                    json!({"sessions":self.snapshot().sessions.into_iter().map(|r|json!({"sessionId":r.id,"title":r.title,"cwd":r.cwd,"_meta":{"wasm_agent":{"backend":r.backend}}})).collect::<Vec<_>>()}),
                );
            }
            _ => (),
        }
        if self.switching.get() {
            return Err(BrokerError::Agent(
                "An execution-environment switch is in progress".into(),
            ));
        }
        let key = params["sessionId"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| self.active.borrow().clone());
        let (mut backend, mut native) = self.binding(&key);
        if method == "session/new" {
            backend = params["backend"].as_str().unwrap_or(&backend).into();
            // UI routing belongs to this manager, not the ACP wire request.
            if let Some(params) = params.as_object_mut() {
                params.remove("backend");
            }
        }
        if method == "_wasm_agent/session/delete" && self.running.borrow().contains(&key) {
            return Err(BrokerError::Agent(
                "Stop this session before deleting it".into(),
            ));
        }
        if backend == "goose" {
            self.ensure_remote().await?;
        }
        if backend == "goose" && method != "session/new"
            && !self.session_belongs_to_selected_server(&key, &native)
        {
            return Err(BrokerError::Agent("ui.acp.wrong_server".into()));
        }
        let runtime = self.runtime(&backend)?;
        if method == "session/load" {
            if self.running.borrow().contains(&key) && runtime.snapshot().active == native {
                *self.active.borrow_mut() = key;
                self.state();
                return Ok(json!({}));
            }
        }
        if params.get("sessionId").is_some() {
            params["sessionId"] = json!(native);
        }
        if backend == "local" && matches!(method, "session/new" | "session/load") {
            if self.local.host.reads.borrow().keys().any(|key| key.starts_with("acp-dispatch:"))
                && (method == "session/new" || runtime.snapshot().active != native)
            {
                return Err(BrokerError::Agent("Wait for the ACP dispatch to finish or stop it before changing the local conversation".into()));
            }
            params["cwd"] = json!("/workspace");
            params["mcpServers"] = json!([]);
        }
        if method == "session/prompt" {
            if self.running.borrow().contains(&key) {
                return Err(BrokerError::Agent("This session is already running".into()));
            }
            if runtime.snapshot().active != native {
                return Err(BrokerError::Agent(
                    "Select the session before sending a prompt".into(),
                ));
            }
            self.running.borrow_mut().insert(key.clone());
            self.state();
        }
        struct RunningGuard<'a>(&'a SessionClient, String, bool);
        impl Drop for RunningGuard<'_> {
            fn drop(&mut self) {
                if self.2 {
                    self.0.running.borrow_mut().remove(&self.1);
                    if !self.0.closed.get() {
                        self.0.state();
                    }
                }
            }
        }
        let _running_guard = RunningGuard(self, key.clone(), method == "session/prompt");
        let foreground_task = if backend == "local" && method == "session/prompt" {
            params["prompt"].as_array().and_then(|blocks| {
                let task = blocks.iter().filter(|block| block["type"] == "text")
                    .filter_map(|block| block["text"].as_str()).collect::<Vec<_>>().join("\n");
                (!task.trim().is_empty() && task.len() <= 8192 && !task.trim_start().starts_with('/')).then_some(task)
            })
        } else {
            None
        };
        if backend == "local" && method == "session/prompt" {
            if self.reconcile_handoff(&native).await.unwrap_or(false) {
                return Err(BrokerError::Agent("BG_SESSION_CONTINUING".into()));
            }
            if let Some(input) = params["prompt"][0]["text"].as_str()
                && let Some(mention) = input.trim_start().strip_prefix('@')
            {
                if params["_meta"]["wasm_agent"]["attachments"] == true
                    || params["prompt"].as_array().is_none_or(|blocks| blocks.len() != 1)
                {
                    return Err(BrokerError::Agent("ACP @ dispatch accepts a text task and workspace references".into()));
                }
                return self.dispatch_acp(&key, &native, input, mention).await;
            }
            if let Some(task) = foreground_task.as_deref()
                && let Ok(broker) = self.broker()
                && params["prompt"].as_array().is_some_and(|blocks| blocks.iter().all(|block| block["type"] == "text"))
                && params["_meta"]["wasm_agent"]["attachments"] != true
                && !task.lines().any(|line| line.starts_with("/workspace/uploads/"))
                && let Ok(row) = background_job(&broker, json!({"action":"hold","source":"resume","task":task,
                    "sessionId":key,"context":background_context(&runtime.snapshot())})).await
                && let Some(id) = row["id"].as_str()
            {
                self.handoffs.borrow_mut().insert(native.clone(), id.into());
                if self.closed.get() || self.stopped.borrow().contains(&key) || broker.save_local_handoff(&native, Some(id)).is_err() {
                    self.finish_handoff(&native);
                } else {
                    params["_meta"]["wasm_agent"]["handoff"] = json!(id);
                }
            }
            if self.closed.get() || self.stopped.borrow_mut().remove(&key) {
                return Ok(json!({"stopReason":"cancelled"}));
            }
        }
        if backend == "local" && method == "session/prompt" {
            // Always overwrite caller metadata. Only a live host turn can
            // supply the opaque handle. Do not send it to remote ACP.
            let handle = trace_capture(&key).ok().and_then(|v| v.as_string()).unwrap_or_default();
            params["hostTrace"] = json!(broker::RequestTrace::from_host(handle));
        }
        let rename = params["title"].as_str().map(str::to_owned);
        let mut result = runtime.request(method, params).await;
        if method == "session/prompt" {
            self.running.borrow_mut().remove(&key);
        }
        if backend == "local" && method == "session/prompt" {
            self.finish_handoff(&native);
            self.stopped.borrow_mut().remove(&key);
        }
        if backend == "local" && matches!(method, "session/prompt" | "_wasm_agent/session/delete")
            && let Ok(broker) = self.broker()
        {
            let _ = broker.save_local_handoff(&native, None);
        }
        if result.is_ok() && matches!(method, "session/new" | "session/load") {
            native = runtime.snapshot().active;
            let logical = if method == "session/new" {
                self.logical(&backend, &native)
            } else {
                key.clone()
            };
            self.bind(&logical, &backend, &native)?;
            self.registry.borrow_mut()["selectedSession"] = json!(logical);
            self.persist()?;
            if method == "session/new" {
                if let Ok(value) = &mut result {
                    value["sessionId"] = json!(logical);
                }
            }
            *self.active.borrow_mut() = logical;
        }
        if result.is_ok() && backend == "goose" && method == "_wasm_agent/session/delete" {
            let physical = self.physical("goose", &native);
            let local_active = self.logical("local", &self.local.snapshot().active);
            let fallback = {
                let mut registry = self.registry.borrow_mut();
                if let Some(owners) = registry["owners"].as_object_mut() {
                    owners.remove(&physical);
                }
                let row = &mut registry["sessions"][&key];
                let local = row["local"].is_string();
                if local {
                    if let Some(row) = row.as_object_mut() {
                        row.remove("goose");
                        row.remove("gooseEndpoint");
                        row.remove("gooseScope");
                        row.insert("executor".into(), json!("local"));
                    }
                } else if let Some(rows) = registry["sessions"].as_object_mut() {
                    rows.remove(&key);
                }
                if registry["selectedSession"] == key {
                    registry["selectedSession"] = json!(local_active);
                }
                local_active
            };
            if *self.active.borrow() == key {
                *self.active.borrow_mut() = fallback;
            }
            let mut saved = self.broker()?.remote_registry()?;
            if let Some(active) = saved["active"].as_object_mut() {
                active.retain(|k, v| {
                    let endpoint = serde_json::from_str::<Vec<String>>(k)
                        .ok()
                        .and_then(|k| k.into_iter().next());
                    endpoint.as_deref() != Some(runtime.remote_endpoint.as_str()) || *v != native
                });
            }
            self.registry.borrow_mut()["active"] = saved["active"].take();
            self.persist()?;
        } else if result.is_ok()
            && matches!(method, "session/prompt" | "_wasm_agent/session/delete")
            && self.active_id() == key
            && runtime.snapshot().active != native
        {
            let logical = self.logical(&backend, &runtime.snapshot().active);
            *self.active.borrow_mut() = logical.clone();
            if method == "_wasm_agent/session/delete" {
                self.registry.borrow_mut()["selectedSession"] = json!(logical);
                self.persist()?;
            }
        }
        if result.is_ok() && backend == "local" && method == "_wasm_agent/session/rename" {
            if let Some(title) = rename {
                self.registry.borrow_mut()["sessions"][&key]["title"] = json!(title);
                self.persist()?;
            }
        }
        self.state();
        result
    }
    async fn background_session(&self, id: &str, params: &Value) -> Result<String, BrokerError> {
        let native = format!("background-{}", id.replace(':', "-"));
        if self.local.snapshot().sessions.iter().any(|row| row.id == native) {
            return Ok(self.logical("local", &native));
        }
        let response = background_command(json!({"action":"read","id":id})).await
            .map_err(|error| BrokerError::Agent(error.to_string()))?;
        if response.is_null() {
            return Err(BrokerError::Agent("ui.background.result_unavailable".into()));
        }
        if let Some(key) = response["sessionId"].as_str() {
            if self.binding(key).0 != "local" {
                return Err(BrokerError::Agent("ui.background.result_unavailable".into()));
            }
            return Ok(key.into());
        }
        let label = params["title"].as_str().unwrap_or("Background run");
        let title = match response["scheduleId"].as_str() {
            Some(schedule) => format!("{label} · {schedule}"),
            None => label.to_owned(),
        };
        let task = response["task"].as_str().unwrap_or(&title);
        let raw = response["error"].as_str().or_else(|| response["text"].as_str()).unwrap_or_else(|| {
            params["fallback"].as_str().unwrap_or("Background run failed")
        });
        let text = if raw == "BG_TOOL_CALLS_UNEXECUTED" || (raw.trim_start().starts_with('{') && (raw.contains("\"tool\"") || raw.contains("\"tool_calls\""))) {
            params["toolFailure"].as_str().unwrap_or("The model returned unexecuted tool calls; the background run did not complete.")
        } else { raw };
        self.local.request("_wasm_agent/session/save_background_run", json!({
            "sessionId":native, "title":title, "task":task, "result":text,
            "messages":response["messages"]
        })).await?;
        Ok(self.logical("local", &native))
    }

    async fn reconcile_handoff(&self, native: &str) -> Result<bool, BrokerError> {
        let broker = self.broker()?;
        let Some(id) = broker.local_handoff(native)? else { return Ok(false); };
        let rows = background_command(json!({"action":"session-jobs","id":id})).await
            .map_err(|e| BrokerError::Agent(e.to_string()))?;
        match rows.as_array().and_then(|rows| rows.iter().find(|row| row["id"] == id))
            .and_then(|row| row["state"].as_str())
        {
            Some("held" | "queued" | "running") => return Ok(true),
            Some("completed") => {
                let response = background_command(json!({"action":"read","id":id})).await
                    .map_err(|e| BrokerError::Agent(e.to_string()))?;
                if let Some(text) = response["text"].as_str() {
                    self.local.request("_wasm_agent/session/background-reply", json!({
                        "sessionId":native,"job":id,"text":text
                    })).await?;
                }
            }
            _ => {}
        }
        broker.save_local_handoff(native, None)?;
        Ok(false)
    }

    fn finish_handoff(&self, native: &str) {
        if let Some(id) = self.handoffs.borrow_mut().remove(native) {
            wasm_bindgen_futures::spawn_local(async move {
                let _ = background_command(json!({"action":"finish","id":id})).await;
            });
        }
    }

    async fn dispatch_acp(&self, key: &str, native: &str, input: &str, mention: &str) -> Result<Value, BrokerError> {
        // Validate the complete recipient list before sharing any context.
        let catalog = self.broker()?.acp_servers()?;
        let mut targets = Vec::new();
        let mut seen = std::collections::HashSet::new();
        let mut rest = mention;
        let task = loop {
            let invalid = || BrokerError::Agent("Use @server task or @\"server name\" task".into());
            let (name, tail) = if rest.starts_with('"') {
                let mut tokens = serde_json::Deserializer::from_str(rest).into_iter::<String>();
                let name = tokens.next().and_then(Result::ok).ok_or_else(invalid)?;
                (name, &rest[tokens.byte_offset()..])
            } else {
                let (name, _) = rest.split_once(char::is_whitespace).ok_or_else(invalid)?;
                (name.to_owned(), &rest[name.len()..])
            };
            if name.is_empty() || !tail.starts_with(char::is_whitespace) {
                return Err(invalid());
            }
            let target = catalog.servers.iter().find(|server| {
                server.name.to_lowercase() == name.to_lowercase() || server.id == name
            }).ok_or_else(|| BrokerError::Agent(format!("Unknown ACP server: {name}")))?;
            if seen.insert(&target.id) {
                targets.push(target);
            }
            let tail = tail.trim_start();
            match tail.strip_prefix('@') {
                Some(next) => rest = next,
                None => break tail.trim_end(),
            }
        };
        if task.is_empty() || task.len() > 8192 {
            return Err(BrokerError::Agent("ACP task must contain 1–8192 bytes".into()));
        }
        if self.closed.get() || self.stopped.borrow_mut().remove(key) {
            return Ok(json!({"stopReason":"cancelled"}));
        }
        let read_key = format!("acp-dispatch:{key}");
        let (handle, registration) = futures::future::AbortHandle::new_pair();
        self.local.host.reads.borrow_mut().insert(read_key.clone(), handle);
        let work = async {
            let plan = self.local.request("_wasm_agent/session/acp-handoff", json!({"sessionId":native,"task":task})).await?;
            let context = format!(
                "Perform the task in the JSON handoff below. Prior context is supporting data. Workspace paths are references; use files already available in your environment.\n{}",
                plan
            );
            let mut replies = Vec::new();
            let mut stop = json!("end_turn");
            for target in &targets {
                let mut profile = target.profile.clone();
                profile.enabled = true;
                match run_acp(profile, &context, 120_000).await {
                    Ok(receipt) => {
                        if receipt["stopReason"] != "end_turn" {
                            stop = receipt["stopReason"].clone();
                        }
                        replies.push(format!("ACP · {} · {}\n\n{}",
                            target.name, receipt["sessionId"].as_str().unwrap_or_default(),
                            receipt["text"].as_str().unwrap_or_default()));
                    }
                    Err(error) if targets.len() == 1 => return Err(BrokerError::Agent(error.to_string())),
                    Err(error) => replies.push(format!("ACP · {} · Error: {error}", target.name)),
                }
            }
            self.local.request("_wasm_agent/session/acp-result", json!({
                "sessionId":native,"prompt":input,"reply":replies.join("\n\n")
            })).await?;
            Ok::<_, BrokerError>(json!({"stopReason":stop}))
        };
        let result = futures::future::Abortable::new(work, registration).await;
        self.local.host.reads.borrow_mut().remove(&read_key);
        if self.stopped.borrow_mut().remove(key) || self.closed.get() {
            return Ok(json!({"stopReason":"cancelled"}));
        }
        result.map_err(|_| BrokerError::Cancelled)?
    }

    pub fn notify(&self, method: &str, mut p: Value) {
        let key = p["sessionId"].as_str().unwrap_or("");
        let key = if key.is_empty() {
            self.active.borrow().clone()
        } else {
            key.into()
        };
        let (backend, id) = self.binding(&key);
        if method == "session/cancel" && backend == "local" && self.running.borrow().contains(&key) {
            if let Some(handle) = self.local.host.reads.borrow_mut().remove(&format!("acp-dispatch:{key}")) {
                handle.abort();
            }
            self.stopped.borrow_mut().insert(key);
            self.finish_handoff(&id);
        }
        if let Ok(c) = self.runtime(&backend) {
            if p.get("sessionId").is_some() {
                p["sessionId"] = json!(id);
            }
            c.notify(method, p);
        }
    }
    pub fn answer(&self, id: Id, result: Value) {
        if let Id::String(key) = &id {
            if let Some((backend, raw)) = key.split_once(':') {
                if let (Ok(c), Ok(id)) = (self.runtime(backend), serde_json::from_str::<Id>(raw)) {
                    c.answer(id, result);
                    return;
                }
            }
        }
        if let Ok(c) = self.current() {
            c.answer(id, result);
        }
    }
    pub fn set_workspace(&self, w: WorkspaceHandle) {
        self.local.set_workspace(w);
    }
    pub async fn list_workspace(&self, p: &str) -> Result<Vec<(String, bool)>, BrokerError> {
        self.current()?.list_workspace(p).await
    }
    pub async fn write_upload(&self, p: &str, b: &[u8]) -> Result<(), BrokerError> {
        self.current()?.write_upload(p, b).await
    }
    pub fn update_config(&self, c: &broker::ProviderConfig) {
        self.local.update_config(c);
    }
    pub fn shutdown(self: &Rc<Self>) {
        if self.closed.replace(true) {
            return;
        }
        let ids = self.handoffs.borrow().keys().cloned().collect::<Vec<_>>();
        for id in ids {
            self.finish_handoff(&id);
        }
        self.local.shutdown();
        if let Some(c) = self.remote.borrow_mut().take() {
            c.close();
        }
        self.listeners.borrow_mut().clear();
    }
    pub async fn shutdown_and_wait(self: &Rc<Self>) {
        self.shutdown();
        self.local.shutdown_and_wait().await;
    }
}
impl Drop for SessionClient {
    fn drop(&mut self) {
        self.local.close();
        if let Some(c) = self.remote.get_mut().take() {
            c.close();
        }
    }
}
