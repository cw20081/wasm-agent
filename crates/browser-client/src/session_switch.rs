impl SessionClient {
    async fn switch_executor(self: &Rc<Self>, p: Value) -> Result<Value, BrokerError> {
        use sha2::{Digest, Sha256};
        if self.switching.replace(true) {
            return Err(BrokerError::Agent(
                "An environment switch is already in progress".into(),
            ));
        }
        let _guard = RemoteGate(&self.switching);
        let key = p["sessionId"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| self.active.borrow().clone());
        let target = p["backend"]
            .as_str()
            .ok_or_else(|| BrokerError::Agent("Choose local or goose".into()))?;
        if !["local", "goose"].contains(&target) {
            return Err(BrokerError::Agent("Unknown execution environment".into()));
        }
        let (source, source_id) = self.binding(&key);
        if source == target {
            return Ok(json!({"sessionId":key,"backend":target}));
        }
        if !self.running.borrow().is_empty() {
            return Err(BrokerError::Agent(
                "Wait for active turns to finish or stop them before transferring context".into(),
            ));
        }
        if p["filesReady"] != true {
            return Err(BrokerError::Agent(
                "Confirm the required files are available in the selected environment".into(),
            ));
        }
        if source == "goose" || target == "goose" {
            self.ensure_remote().await?;
        }
        let from = self.runtime(&source)?;
        let to = self.runtime(target)?;
        if from.snapshot().active != source_id {
            return Err(BrokerError::Agent(
                "Select the source session before switching its executor".into(),
            ));
        }
        let broker = self.broker()?;
        let checkpoint: Value =
            if source == "local" {
                let archive = from
                    .peer
                    .request(
                        "_wasm_agent/session/checkpoint",
                        json!({"sessionId":source_id}),
                    )
                    .await
                    .map_err(|e| BrokerError::Agent(e.to_string()))?;
                let bytes = broker.open_blob(
                    "session-export/v1",
                    archive["sealed"]
                        .as_str()
                        .ok_or_else(|| BrokerError::Agent("Invalid checkpoint".into()))?,
                )?;
                serde_json::from_slice(&bytes)?
            } else {
                let result = from
                    .remote_rpc(
                        "_goose/unstable/session/export",
                        json!({"sessionId":source_id,"format":"json"}),
                    )
                    .await?;
                serde_json::from_str(result["data"].as_str().ok_or_else(|| {
                    BrokerError::Agent("Goose did not export Session JSON".into())
                })?)?
            };
        let cwd = if target == "local" {
            "/workspace".to_owned()
        } else {
            p["cwd"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .or_else(|| {
                    to.snapshot()
                        .sessions
                        .iter()
                        .find(|s| !s.cwd.is_empty())
                        .map(|s| s.cwd.clone())
                })
                .or_else(|| {
                    broker
                        .remote_goose()
                        .ok()
                        .map(|p| p.cwd)
                        .filter(|s| !s.is_empty())
                })
                .ok_or_else(|| {
                    BrokerError::Agent(
                        "Select an existing Goose workspace or enter a Linux path".into(),
                    )
                })?
        };
        let digest = format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(&json!([
                key,
                source,
                target,
                checkpoint["conversation"],
                to.remote_endpoint,
                cwd
            ]))?)
        );
        let marker = format!("[wasm:{digest}]");
        let title = self
            .snapshot()
            .sessions
            .iter()
            .find(|s| s.id == key)
            .map(|s| s.title.clone())
            .unwrap_or_else(|| "Conversation".into());
        let timestamp = String::from(js_sys::Date::new_0().to_iso_string());
        let session =
            crate::checkpoint::session(&checkpoint, &cwd, &format!("{marker} {title}"), &timestamp)
                .map_err(BrokerError::Agent)?;
        let receipt = self.registry.borrow()["transfers"][&digest].clone();
        let native = if let Some(id) = receipt["nativeId"].as_str() {
            id.to_owned()
        } else if receipt["status"] == "pending" {
            if target == "goose" {
                to.refresh_remote_sessions().await?;
            }
            let matches = to
                .snapshot()
                .sessions
                .into_iter()
                .filter(|s| s.title.starts_with(&marker))
                .collect::<Vec<_>>();
            if matches.len() != 1 {
                return Err(BrokerError::Agent(format!(
                    "Previous import outcome is uncertain; inspect {marker}. The import has not been repeated."
                )));
            }
            matches[0].id.clone()
        } else {
            self.registry.borrow_mut()["transfers"][&digest] = json!({"status":"pending","logicalId":key,"source":source,"target":target,"marker":marker});
            self.persist()?;
            let result = if target == "local" {
                to.request("_wasm_agent/session/import_checkpoint",json!({"conversation":session["conversation"],"title":format!("{marker} {title}")})).await?
            } else {
                to.remote_rpc(
                    "_goose/unstable/session/import",
                    json!({"input":session.to_string()}),
                )
                .await?
            };
            result["sessionId"]
                .as_str()
                .ok_or_else(|| BrokerError::Agent("Import returned no native session ID".into()))?
                .to_owned()
        };
        self.registry.borrow_mut()["transfers"][&digest]["nativeId"] = json!(native);
        self.persist()?;
        if target == "goose" {
            to.refresh_remote_sessions().await?;
        }
        to.request(
            "session/load",
            json!({"sessionId":native,"cwd":cwd,"mcpServers":[]}),
        )
        .await?;
        self.registry.borrow_mut()["sessions"][&key]["title"] = json!(title);
        self.bind(&key, &source, &source_id)?; // preserve both physical histories
        self.bind(&key, target, &native)?;
        self.registry.borrow_mut()["transfers"][&digest]["status"] = json!("ready");
        self.persist()?;
        self.registry.borrow_mut()["selectedSession"] = json!(key);
        self.persist()?;
        *self.active.borrow_mut() = key.clone();
        self.state();
        Ok(json!({"sessionId":key,"nativeSessionId":native,"backend":target}))
    }
    pub async fn handoff_to_goose(self: &Rc<Self>) -> Result<String, BrokerError> {
        if self.remote.borrow().is_none() {
            self.reconnect_remote().await?;
        }
        let result = self
            .switch_executor(json!({"backend":"goose","filesReady":true}))
            .await?;
        Ok(result["sessionId"].as_str().unwrap_or("").into())
    }
}
