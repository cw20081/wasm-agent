impl RuntimeClient {
    async fn remote_extensions(&self, native: &str, p: Value) -> Result<Value, BrokerError> {
        if self.remote_busy.replace(true) {
            return Err(BrokerError::Agent(
                "Remote session operation in progress".into(),
            ));
        }
        let _guard = RemoteGate(&self.remote_busy);
        if self.view_snapshot().active != native {
            return Err(BrokerError::Agent(
                "Select the remote session before managing extensions".into(),
            ));
        }
        let action = p["action"].as_str().unwrap_or_default();
        let key = p["key"].as_str().unwrap_or_default();
        let session = self
            .remote_rpc(
                "_goose/unstable/session/extensions/list",
                json!({"sessionId":native}),
            )
            .await?;
        let active = session["extensions"].as_array().ok_or_else(|| {
            BrokerError::Agent("Invalid Goose session extensions response".into())
        })?;
        if action == "remove" {
            if !active.iter().any(|entry| entry["extensionKey"] == key) {
                return Err(BrokerError::Agent(
                    "Extension is not active for this session".into(),
                ));
            }
            return self
                .remote_rpc(
                    "_goose/unstable/session/extensions/remove",
                    json!({"sessionId":native,"extensionKey":key}),
                )
                .await;
        }
        let catalog = self
            .remote_rpc("_goose/unstable/config/extensions/list", json!({}))
            .await?;
        let installed = catalog["extensions"]
            .as_array()
            .ok_or_else(|| BrokerError::Agent("Invalid Goose extensions response".into()))?;
        if action == "add" {
            let extension = installed
                .iter()
                .find(|entry| entry["configKey"] == key)
                .map(|entry| &entry["extension"])
                .filter(|entry| entry.is_object())
                .ok_or_else(|| {
                    BrokerError::Agent("Extension is not configured on this Goose server".into())
                })?;
            return self
                .remote_rpc(
                    "_goose/unstable/session/extensions/add",
                    json!({"sessionId":native,"extension":extension}),
                )
                .await;
        }
        if action != "list" {
            return Err(BrokerError::Agent("Invalid extension operation".into()));
        }
        // Extension definitions may contain credentials. Return only display fields.
        fn labels(entries: &[Value], key: &str) -> Vec<Value> {
            entries.iter().filter_map(|entry| {
                let id = entry[key].as_str()?;
                let extension = &entry["extension"];
                let name = extension["display_name"].as_str()
                    .or_else(|| extension["displayName"].as_str())
                    .or_else(|| extension["name"].as_str()).unwrap_or(id);
                Some(json!({"key":id,"name":name,"type":extension["type"].as_str().unwrap_or_default()}))
            }).collect()
        }
        Ok(
            json!({"installed":labels(installed,"configKey"),"active":labels(active,"extensionKey")}),
        )
    }
}
