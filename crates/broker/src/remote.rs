//! Remote authentication is a separate AEAD blob, never an agent storage capability.
use crate::{storage, Broker, BrokerError, STORAGE_KEY};
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

#[derive(Clone, Default, Serialize, Deserialize)]
pub struct RemoteGoose {
    pub enabled: bool,
    pub endpoint: String,
    pub cwd: String,
    pub secret: Zeroizing<String>,
    #[serde(default)]
    pub connection: RpcConnection,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RpcConnection {
    #[default]
    Direct,
    Extension,
    Userscript,
}

impl RpcConnection {
    fn is_direct(&self) -> bool {
        matches!(self, Self::Direct)
    }
}

const ACP_SERVERS: &str = "acp_servers";

#[derive(Clone, Serialize, Deserialize)]
pub struct AcpServer {
    pub id: String,
    pub name: String,
    pub profile: RemoteGoose,
    #[serde(default)]
    pub isolate: bool,
}
impl AcpServer {
    pub fn scope(&self) -> String {
        if self.isolate {
            format!("{}#{}", self.profile.endpoint, self.id)
        } else {
            self.profile.endpoint.clone()
        }
    }
}

#[derive(Default, Serialize, Deserialize)]
pub struct AcpServers {
    pub selected: String,
    pub servers: Vec<AcpServer>,
}

impl AcpServers {
    pub fn selected(&self) -> Option<&AcpServer> {
        self.servers.iter().find(|server| server.id == self.selected)
    }

    pub fn public(&self) -> serde_json::Value {
        use serde_json::json;
        json!({"selected":self.selected,"servers":self.servers.iter().map(|server| json!({
            "id":server.id,"name":server.name,"endpoint":server.profile.endpoint,
            "cwd":server.profile.cwd,"hasSecret":!server.profile.secret.is_empty(),
            "resume":server.profile.enabled,"connection":server.profile.connection
        })).collect::<Vec<_>>()})
    }
}

impl Broker {
    pub fn acp_servers(&self) -> Result<AcpServers, BrokerError> {
        let (file, _) = self.profile_file()?;
        if let Some(value) = file.blobs.get(ACP_SERVERS) {
            return Ok(serde_json::from_slice(&self.vault.open(ACP_SERVERS, value)?)?);
        }
        let legacy = |label: &str| -> Result<RemoteGoose, BrokerError> {
            match file.blobs.get(label) {
                Some(value) => Ok(serde_json::from_slice(&self.vault.open(label, value)?)?),
                None => Ok(RemoteGoose::default()),
            }
        };
        let chat = legacy("remote_goose")?;
        let delegate = legacy("acp_delegate")?;
        let mut catalog = AcpServers::default();
        if !chat.endpoint.is_empty() {
            catalog.servers.push(AcpServer {
                id: "legacy-chat".into(),
                name: "Remote ACP".into(),
                profile: chat,
                isolate: false,
            });
        }
        if !delegate.endpoint.is_empty()
            && !catalog.servers.iter().any(|server| {
                server.profile.endpoint == delegate.endpoint
                    && server.profile.cwd == delegate.cwd
                    && server.profile.secret == delegate.secret
            })
        {
            let isolate = catalog.servers.iter().any(|server| server.profile.endpoint == delegate.endpoint);
            catalog.servers.push(AcpServer {
                id: "legacy-delegate".into(),
                name: "Delegation ACP".into(),
                profile: delegate,
                isolate,
            });
        }
        if let Some(server) = catalog.servers.first() {
            catalog.selected.clone_from(&server.id);
        }
        Ok(catalog)
    }

    pub fn save_acp_servers(&self, catalog: &AcpServers) -> Result<(), BrokerError> {
        let (mut file, _) = self.profile_file()?;
        let bytes = Zeroizing::new(serde_json::to_vec(catalog)?);
        file.blobs.insert(ACP_SERVERS.into(), self.vault.seal(ACP_SERVERS, &bytes)?);
        file.blobs.remove("remote_goose");
        file.blobs.remove("acp_delegate");
        storage::set(STORAGE_KEY, &file.to_json()?)
    }

    pub fn background_hook_digest(&self) -> Result<Option<String>, BrokerError> {
        let (file, _) = self.profile_file()?;
        match file.blobs.get("background_hook_consent") {
            Some(blob) => Ok(Some(serde_json::from_slice(
                &self.vault.open("background_hook_consent", blob)?,
            )?)),
            None => Ok(None),
        }
    }

    pub fn save_background_hook_digest(&self, digest: Option<&str>) -> Result<(), BrokerError> {
        let (mut file, _) = self.profile_file()?;
        match digest {
            Some(digest) => {
                file.blobs.insert(
                    "background_hook_consent".into(),
                    self.vault
                        .seal("background_hook_consent", &serde_json::to_vec(digest)?)?,
                );
            }
            None => {
                file.blobs.remove("background_hook_consent");
            }
        }
        storage::set(STORAGE_KEY, &file.to_json()?)
    }

    pub fn remote_goose(&self) -> Result<RemoteGoose, BrokerError> {
        Ok(self.acp_servers()?.selected().map(|server| server.profile.clone()).unwrap_or_default())
    }
}

impl RemoteGoose {
    pub fn validate(&self) -> Result<(), BrokerError> {
        if !self.enabled && self.endpoint.is_empty() {
            return Ok(());
        }
        let url =
            url::Url::parse(&self.endpoint)
            .map_err(|_| BrokerError::Agent("ui.acp.invalid_url".into()))?;
        let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
        if !(url.scheme() == "https" || (url.scheme() == "http" && local)
            || crate::fetch::is_proxy_scheme_url(&self.endpoint))
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err(BrokerError::Agent("ui.acp.https_required".into()));
        }
        if self.enabled
            && (self.secret.contains(['\r', '\n'])
                || (!self.cwd.is_empty() && !self.cwd.starts_with('/'))
                || self.cwd.contains('\0'))
        {
            return Err(BrokerError::Agent(
                "ui.acp.invalid_credential_or_path".into(),
            ));
        }
        Ok(())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn remote_profile_rejects_plaintext_network_and_token_urls() {
        for endpoint in [
            "http://example.com/acp",
            "https://u:p@example.com/acp",
            "https://example.com/acp?token=key",
            "https://example.com/acp#key",
        ] {
            let p = RemoteGoose {
                connection: RpcConnection::Direct,
                enabled: true,
                endpoint: endpoint.into(),
                cwd: "/work".into(),
                secret: Zeroizing::new("secret".into()),
            };
            assert!(p.validate().is_err());
        }
        for endpoint in [
            "https://example.com/acp",
            "http://127.0.0.1:3284/acp",
            "http://[::1]:3284/acp",
            "tail://nas.internal/acp",
        ] {
            let p = RemoteGoose {
                connection: RpcConnection::Direct,
                enabled: true,
                endpoint: endpoint.into(),
                cwd: "/work".into(),
                secret: Zeroizing::new("secret".into()),
            };
            p.validate().unwrap();
            let v = vault::Vault::generate().unwrap();
            let bytes = Zeroizing::new(serde_json::to_vec(&p).unwrap());
            let ciphertext = v.seal("remote_goose", &bytes).unwrap();
            assert!(!serde_json::to_string(&ciphertext)
                .unwrap()
                .contains("secret"));
            assert!(v.open("index", &ciphertext).is_err());
            let restored: RemoteGoose =
                serde_json::from_slice(&v.open("remote_goose", &ciphertext).unwrap()).unwrap();
            assert_eq!(*restored.secret, "secret");
        }
    }
}

impl Broker {
    /// Cursor and handoff receipts share the Vault AEAD boundary; they contain no secrets.
    pub fn remote_registry(&self) -> Result<serde_json::Value, BrokerError> {
        let (file, _) = self.profile_file()?;
        match file.blobs.get("remote_registry") {
            Some(value) => Ok(serde_json::from_slice(
                &self.vault.open("remote_registry", value)?,
            )?),
            None => Ok(serde_json::json!({"active":{},"handoffs":{}})),
        }
    }
    pub fn save_remote_registry(&self, value: &serde_json::Value) -> Result<(), BrokerError> {
        let (mut file, _) = self.profile_file()?;
        let bytes = Zeroizing::new(serde_json::to_vec(value)?);
        file.blobs.insert(
            "remote_registry".into(),
            self.vault.seal("remote_registry", &bytes)?,
        );
        storage::set(STORAGE_KEY, &file.to_json()?)
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct RemoteWorkspaceOptions {
    pub mcp: Vec<RemoteMcp>,
    pub files_route: String,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RemoteMcp {
    pub name: String,
    pub url: String,
    #[serde(default, rename = "type", skip_serializing_if = "Option::is_none")]
    pub transport: Option<String>,
    #[serde(default, skip_serializing_if = "RpcConnection::is_direct")]
    pub connection: RpcConnection,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub headers: Vec<McpHeader>,
}
impl RemoteWorkspaceOptions {
    fn validate(&self) -> Result<(), BrokerError> {
        let route = &self.files_route;
        if !route.is_empty()
            && (!route.starts_with('/')
                || route.len() > 128
                || !route[1..].split('/').all(|p| {
                    !p.is_empty()
                        && p.bytes()
                            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
                }))
        {
            return Err(BrokerError::Corrupt(
                "Invalid remote files route; enter a same-origin path such as /workspace-files",
            ));
        }
        let mut names = std::collections::HashSet::new();
        if self.mcp.len() > 16 {
            return Err(BrokerError::Corrupt(
                "At most 16 remote MCP servers can be configured",
            ));
        }
        for server in &self.mcp {
            if server
                .transport
                .as_deref()
                .is_some_and(|kind| kind != "http")
            {
                return Err(BrokerError::Corrupt(
                    "Only Streamable HTTP MCP is supported",
                ));
            }
            let mut headers = std::collections::HashSet::new();
            for header in &server.headers {
                let name = header.name.to_ascii_lowercase();
                if !secret_name(&name)
                    || !headers.insert(name.clone())
                    || matches!(
                        name.as_str(),
                        "accept"
                            | "content-type"
                            | "cookie"
                            | "host"
                            | "connection"
                            | "content-length"
                            | "origin"
                            | "referer"
                    )
                    || ["mcp-", "sec-", "proxy-"]
                        .iter()
                        .any(|prefix| name.starts_with(prefix))
                    || secret_reference(&header.value).is_none()
                {
                    return Err(BrokerError::Agent("ui.secrets.reference".into()));
                }
            }
            let url = url::Url::parse(&server.url)
                .map_err(|_| BrokerError::Corrupt("Invalid MCP URL"))?;
            if !(matches!(url.scheme(), "https" | "http")
                || crate::fetch::is_proxy_scheme_url(&server.url))
                || (!server.headers.is_empty()
                    && url.scheme() != "https"
                    && !crate::fetch::is_proxy_scheme_url(&server.url)
                    && !matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")))
                || url.host_str().is_none()
                || !url.username().is_empty()
                || url.password().is_some()
                || url.fragment().is_some()
                || url.query().is_some()
                || server.url.len() > 2048
                || server.name.is_empty()
                || server.name.len() > 64
                || !server
                    .name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
                || !names.insert(&server.name)
            {
                return Err(BrokerError::Corrupt(
                    "MCP requires a unique name and an HTTP(S) URL without credentials, query or fragment",
                ));
            }
        }
        Ok(())
    }
}

impl Broker {
    pub fn remote_workspace_options(
        &self,
        endpoint: &str,
    ) -> Result<RemoteWorkspaceOptions, BrokerError> {
        let (file, _) = self.profile_file()?;
        let Some(sealed) = file.blobs.get("remote_workspace_options") else {
            return Ok(RemoteWorkspaceOptions::default());
        };
        let all: std::collections::BTreeMap<String, RemoteWorkspaceOptions> =
            serde_json::from_slice(&self.vault.open("remote_workspace_options", sealed)?)?;
        Ok(all.get(endpoint).cloned().unwrap_or_default())
    }

    pub fn save_remote_workspace_options(
        &self,
        options: RemoteWorkspaceOptions,
    ) -> Result<(), BrokerError> {
        let profile = self.remote_goose()?;
        if profile.endpoint.is_empty() {
            return Err(BrokerError::Corrupt("Configure the ACP endpoint first"));
        }
        options.validate()?;
        let (mut file, _) = self.profile_file()?;
        let mut all: std::collections::BTreeMap<String, RemoteWorkspaceOptions> =
            match file.blobs.get("remote_workspace_options") {
                Some(sealed) => {
                    serde_json::from_slice(&self.vault.open("remote_workspace_options", sealed)?)?
                }
                None => Default::default(),
            };
        all.insert(profile.endpoint, options);
        let bytes = Zeroizing::new(serde_json::to_vec(&all)?);
        file.blobs.insert(
            "remote_workspace_options".into(),
            self.vault.seal("remote_workspace_options", &bytes)?,
        );
        storage::set(STORAGE_KEY, &file.to_json()?)
    }
}

impl Broker {
    pub fn local_mcp(&self) -> Result<Vec<RemoteMcp>, BrokerError> {
        let (file, _) = self.profile_file()?;
        match file.blobs.get("local_mcp") {
            Some(value) => Ok(serde_json::from_slice(
                &self.vault.open("local_mcp", value)?,
            )?),
            None => Ok(Vec::new()),
        }
    }

    pub fn save_local_mcp(&self, mcp: Vec<RemoteMcp>) -> Result<(), BrokerError> {
        let options = RemoteWorkspaceOptions {
            mcp,
            ..Default::default()
        };
        options.validate()?;
        for server in &options.mcp {
            let url = url::Url::parse(&server.url)
                .map_err(|_| BrokerError::Corrupt("Invalid MCP URL"))?;
            if url.scheme() != "https"
                && !crate::fetch::is_proxy_scheme_url(&server.url)
                && !matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
            {
                return Err(BrokerError::Corrupt(
                    "Local MCP requires HTTPS except on loopback or a connection-proxy scheme",
                ));
            }
        }
        let (mut file, _) = self.profile_file()?;
        let bytes = Zeroizing::new(serde_json::to_vec(&options.mcp)?);
        file.blobs
            .insert("local_mcp".into(), self.vault.seal("local_mcp", &bytes)?);
        storage::set(STORAGE_KEY, &file.to_json()?)
    }
}

fn secret_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn secret_reference(value: &str) -> Option<(&str, &str)> {
    let (prefix, name) = if let Some(name) = value.strip_prefix("!secret.") {
        ("", name)
    } else {
        ("Bearer ", value.strip_prefix("Bearer !secret.")?)
    };
    secret_name(name).then_some((prefix, name))
}

impl Broker {
    pub fn plugin_launch(&self, id: &str, resolve: bool) -> Result<String, BrokerError> {
        if !secret_name(id) {
            return Err(BrokerError::Agent("ui.tools.invalid".into()));
        }
        let (file, _) = self.profile_file()?;
        let label = format!("plugin_launch:{id}");
        let Some(blob) = file.blobs.get(&label) else {
            return Ok("{}".into());
        };
        let mut value: serde_json::Value = serde_json::from_slice(&self.vault.open(&label, blob)?)?;
        if resolve {
            // References never authorize themselves: only names the user
            // explicitly granted to this plugin (plugin_grants:{id}) resolve.
            let grants = self.plugin_grants(&file, id)?;
            resolve_authorized_references(&mut value, &self.secrets(&file)?, &grants)?;
        }
        Ok(serde_json::to_string(&value)?)
    }

    pub fn save_plugin_launch(&self, id: &str, settings: &str) -> Result<(), BrokerError> {
        if !secret_name(id) || settings.len() > 64 * 1024 {
            return Err(BrokerError::Agent("ui.tools.invalid".into()));
        }
        let value: serde_json::Value = serde_json::from_str(settings)?;
        if !value.is_object() {
            return Err(BrokerError::Agent("ui.tools.invalid".into()));
        }
        let (mut file, _) = self.profile_file()?;
        let mut references = std::collections::BTreeSet::new();
        collect_plugin_references(&value, &mut references, 0)?;
        let secrets = self.secrets(&file)?;
        if let Some(name) = references.iter().find(|name| !secrets.contains_key(*name)) {
            return Err(BrokerError::Agent(format!("ui.secrets.missing: {name}")));
        }
        let label = format!("plugin_launch:{id}");
        file.blobs
            .insert(label.clone(), self.vault.seal(&label, settings.as_bytes())?);
        storage::set(STORAGE_KEY, &file.to_json()?)
    }

    // Resolve `!secret.<name>` references in an already-merged launch config
    // (manifest workspaceLaunchDefaults overlaid with the saved launch blob).
    // A reference in the manifest (or in the saved config) does not authorize
    // itself: only names in the user-granted plugin_grants:{id} set resolve.
    // An ungranted reference fails closed with
    // `ui.secrets.unauthorized: <name>`; a granted but absent credential
    // fails with `ui.secrets.missing: <name>`. Neither reaches the plugin as
    // a literal "!secret.…" string or as plaintext.
    pub fn resolve_plugin_launch(&self, id: &str, settings: &str) -> Result<String, BrokerError> {
        if !secret_name(id) || settings.len() > 64 * 1024 {
            return Err(BrokerError::Agent("ui.tools.invalid".into()));
        }
        let mut value: serde_json::Value = serde_json::from_str(settings)?;
        if !value.is_object() {
            return Err(BrokerError::Agent("ui.tools.invalid".into()));
        }
        let (file, _) = self.profile_file()?;
        let grants = self.plugin_grants(&file, id)?;
        resolve_authorized_references(&mut value, &self.secrets(&file)?, &grants)?;
        Ok(serde_json::to_string(&value)?)
    }

    pub fn plugin_state(&self, id: &str) -> Result<String, BrokerError> {
        if !secret_name(id) {
            return Err(BrokerError::Agent("ui.tools.invalid".into()));
        }
        let (file, _) = self.profile_file()?;
        let label = format!("plugin_state:{id}");
        match file.blobs.get(&label) {
            Some(blob) => {
                let mut value: serde_json::Value =
                    serde_json::from_slice(&self.vault.open(&label, blob)?)?;
                let secrets = self.secrets(&file)?;
                let grants = self.plugin_grants(&file, id)?;
                resolve_plugin_references(&mut value, &secrets, &grants, 0)?;
                Ok(serde_json::to_string(&value)?)
            }
            None => Ok("{}".into()),
        }
    }

    pub fn save_plugin_state(&self, id: &str, state: &str) -> Result<(), BrokerError> {
        if !secret_name(id)
            || state.len() > 256 * 1024
            || !serde_json::from_str::<serde_json::Value>(state)?.is_object()
        {
            return Err(BrokerError::Agent("ui.tools.invalid".into()));
        }
        let (mut file, _) = self.profile_file()?;
        let label = format!("plugin_state:{id}");
        file.blobs
            .insert(label.clone(), self.vault.seal(&label, state.as_bytes())?);
        storage::set(STORAGE_KEY, &file.to_json()?)
    }

    pub fn import_plugin_state(&self, id: &str, state: &str) -> Result<(), BrokerError> {
        if !secret_name(id) || state.len() > 256 * 1024 {
            return Err(BrokerError::Agent("ui.tools.invalid".into()));
        }
        let value: serde_json::Value = serde_json::from_str(state)?;
        if !value.is_object() {
            return Err(BrokerError::Agent("ui.tools.invalid".into()));
        }
        // Imported references are data from the file's author, not user
        // consent: importing never writes plugin_grants. The settings UI may
        // separately ask the user and call grant_plugin_secrets; until then
        // references stay unresolved in plugin_state.
        let (mut file, _) = self.profile_file()?;
        let label = format!("plugin_state:{id}");
        let mut merged: serde_json::Value = match file.blobs.get(&label) {
            Some(blob) => serde_json::from_slice(&self.vault.open(&label, blob)?)?,
            None => serde_json::json!({}),
        };
        let existing = merged.as_object_mut().ok_or(BrokerError::Agent("ui.tools.invalid".into()))?;
        existing.extend(value.as_object().unwrap().clone());
        file.blobs
            .insert(label.clone(), self.vault.seal(&label, &serde_json::to_vec(&merged)?)?);
        storage::set(STORAGE_KEY, &file.to_json()?)
    }

    fn plugin_grants(
        &self,
        file: &vault::VaultFile,
        id: &str,
    ) -> Result<std::collections::BTreeSet<String>, BrokerError> {
        let label = format!("plugin_grants:{id}");
        match file.blobs.get(&label) {
            Some(blob) => Ok(serde_json::from_slice(&self.vault.open(&label, blob)?)?),
            None => Ok(Default::default()),
        }
    }

    /// Names of secrets the user has granted to this plugin (never values).
    pub fn plugin_secret_grants(&self, id: &str) -> Result<Vec<String>, BrokerError> {
        if !secret_name(id) {
            return Err(BrokerError::Agent("ui.tools.invalid".into()));
        }
        let (file, _) = self.profile_file()?;
        Ok(self.plugin_grants(&file, id)?.into_iter().collect())
    }

    /// Record explicit user consent for a plugin to resolve named secrets.
    /// Called only from consent UI; names must already exist in the
    /// credential store so a plugin cannot pre-claim a future secret name.
    pub fn grant_plugin_secrets(&self, id: &str, names: &str) -> Result<(), BrokerError> {
        if !secret_name(id) || names.len() > 8192 {
            return Err(BrokerError::Agent("ui.tools.invalid".into()));
        }
        let names: Vec<String> = serde_json::from_str(names)?;
        if names.len() > 64 || names.iter().any(|name| !secret_name(name)) {
            return Err(BrokerError::Agent("ui.tools.invalid".into()));
        }
        let (mut file, _) = self.profile_file()?;
        let secrets = self.secrets(&file)?;
        if let Some(name) = names.iter().find(|name| !secrets.contains_key(*name)) {
            return Err(BrokerError::Agent(format!("ui.secrets.missing: {name}")));
        }
        let mut grants = self.plugin_grants(&file, id)?;
        grants.extend(names);
        let label = format!("plugin_grants:{id}");
        file.blobs.insert(
            label.clone(),
            self.vault.seal(&label, &serde_json::to_vec(&grants)?)?,
        );
        storage::set(STORAGE_KEY, &file.to_json()?)
    }

    pub fn revoke_plugin_secrets(&self, id: &str) -> Result<(), BrokerError> {
        if !secret_name(id) {
            return Err(BrokerError::Agent("ui.tools.invalid".into()));
        }
        let (mut file, _) = self.profile_file()?;
        file.blobs.remove(&format!("plugin_grants:{id}"));
        storage::set(STORAGE_KEY, &file.to_json()?)
    }

    /// Uninstall cleanup: drop the plugin's vault state, saved launch
    /// config and secret grants so a later plugin reusing the id inherits
    /// nothing.
    pub fn remove_plugin_data(&self, id: &str) -> Result<(), BrokerError> {
        if !secret_name(id) {
            return Err(BrokerError::Agent("ui.tools.invalid".into()));
        }
        let (mut file, _) = self.profile_file()?;
        for kind in ["plugin_state", "plugin_launch", "plugin_grants"] {
            file.blobs.remove(&format!("{kind}:{id}"));
        }
        storage::set(STORAGE_KEY, &file.to_json()?)
    }

    fn secrets(
        &self,
        file: &vault::VaultFile,
    ) -> Result<std::collections::BTreeMap<String, Zeroizing<String>>, BrokerError> {
        match file.blobs.get("credential_store") {
            Some(blob) => Ok(serde_json::from_slice(
                &self.vault.open("credential_store", blob)?,
            )?),
            None => Ok(Default::default()),
        }
    }

    pub fn secret_names(&self) -> Result<Vec<String>, BrokerError> {
        let (file, _) = self.profile_file()?;
        Ok(self.secrets(&file)?.into_keys().collect())
    }

    pub fn change_secret(
        &self,
        name: String,
        value: Option<Zeroizing<String>>,
    ) -> Result<(), BrokerError> {
        if !secret_name(&name)
            || value
                .as_ref()
                .is_some_and(|v| v.is_empty() || v.len() > 8192 || v.chars().any(char::is_control))
        {
            return Err(BrokerError::Agent("ui.secrets.invalid".into()));
        }
        let (mut file, _) = self.profile_file()?;
        let mut secrets = self.secrets(&file)?;
        if let Some(value) = value {
            secrets.insert(name, value);
        } else {
            secrets.remove(&name);
        }
        let bytes = Zeroizing::new(serde_json::to_vec(&secrets)?);
        file.blobs.insert(
            "credential_store".into(),
            self.vault.seal("credential_store", &bytes)?,
        );
        storage::set(STORAGE_KEY, &file.to_json()?)
    }

    pub fn mcp_headers(
        &self,
        server: &RemoteMcp,
    ) -> Result<Vec<(String, Zeroizing<String>)>, BrokerError> {
        if server.headers.is_empty() {
            return Ok(Vec::new());
        }
        let (file, _) = self.profile_file()?;
        let secrets = self.secrets(&file)?;
        server
            .headers
            .iter()
            .map(|header| {
                let (prefix, name) = secret_reference(&header.value)
                    .ok_or(BrokerError::Agent("ui.secrets.reference".into()))?;
                let value = secrets
                    .get(name)
                    .ok_or(BrokerError::Agent("ui.secrets.missing".into()))?;
                Ok((
                    header.name.clone(),
                    Zeroizing::new(format!("{prefix}{}", value.as_str())),
                ))
            })
            .collect()
    }
}

/// Resolve every `!secret.` reference in `value`, failing closed when a
/// reference is not in the user-granted set. Used for launch configs, where
/// silently leaving a literal reference (or resolving it) would both be
/// wrong; plugin_state keeps the lenient literal-preserving behaviour.
fn resolve_authorized_references(
    value: &mut serde_json::Value,
    secrets: &std::collections::BTreeMap<String, Zeroizing<String>>,
    grants: &std::collections::BTreeSet<String>,
) -> Result<(), BrokerError> {
    let mut references = std::collections::BTreeSet::new();
    collect_plugin_references(value, &mut references, 0)?;
    if let Some(name) = references.iter().find(|name| !grants.contains(*name)) {
        return Err(BrokerError::Agent(format!(
            "ui.secrets.unauthorized: {name}"
        )));
    }
    if let Some(name) = references.iter().find(|name| !secrets.contains_key(*name)) {
        return Err(BrokerError::Agent(format!("ui.secrets.missing: {name}")));
    }
    resolve_plugin_references(value, secrets, grants, 0)
}

fn resolve_plugin_references(
    value: &mut serde_json::Value,
    secrets: &std::collections::BTreeMap<String, Zeroizing<String>>,
    grants: &std::collections::BTreeSet<String>,
    depth: usize,
) -> Result<(), BrokerError> {
    if depth > 32 {
        return Err(BrokerError::Agent("ui.tools.invalid".into()));
    }
    match value {
        serde_json::Value::String(text) => {
            if let Some((prefix, name)) =
                secret_reference(text).filter(|(_, name)| grants.contains(*name))
            {
                let secret = secrets
                    .get(name)
                    .ok_or(BrokerError::Agent("ui.secrets.missing".into()))?;
                *text = format!("{prefix}{}", secret.as_str());
            } else if text.starts_with('{') || text.starts_with('[') {
                if let Ok(mut nested) = serde_json::from_str::<serde_json::Value>(text) {
                    resolve_plugin_references(&mut nested, secrets, grants, depth + 1)?;
                    *text = serde_json::to_string(&nested)?;
                }
            }
        }
        serde_json::Value::Object(map) => {
            for item in map.values_mut() {
                resolve_plugin_references(item, secrets, grants, depth + 1)?;
            }
        }
        serde_json::Value::Array(items) => {
            for item in items {
                resolve_plugin_references(item, secrets, grants, depth + 1)?;
            }
        }
        _ => {}
    }
    Ok(())
}

fn collect_plugin_references(
    value: &serde_json::Value,
    grants: &mut std::collections::BTreeSet<String>,
    depth: usize,
) -> Result<(), BrokerError> {
    if depth > 32 {
        return Err(BrokerError::Agent("ui.tools.invalid".into()));
    }
    match value {
        serde_json::Value::String(text) => {
            if let Some((_, name)) = secret_reference(text) {
                grants.insert(name.to_owned());
            } else if text.starts_with('{') || text.starts_with('[') {
                if let Ok(nested) = serde_json::from_str::<serde_json::Value>(text) {
                    collect_plugin_references(&nested, grants, depth + 1)?;
                }
            }
        }
        serde_json::Value::Object(map) => {
            for item in map.values() {
                collect_plugin_references(item, grants, depth + 1)?;
            }
        }
        serde_json::Value::Array(items) => {
            for item in items {
                collect_plugin_references(item, grants, depth + 1)?;
            }
        }
        _ => {}
    }
    Ok(())
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct McpHeader {
    pub name: String,
    pub value: String,
}

#[cfg(test)]
mod plugin_secret_tests {
    use super::*;

    fn secrets() -> std::collections::BTreeMap<String, Zeroizing<String>> {
        [("github_token".to_owned(), Zeroizing::new("s3cret".to_owned()))]
            .into_iter()
            .collect()
    }

    #[test]
    fn ungranted_reference_never_resolves() {
        // A manifest workspaceLaunchDefaults reference authorizes nothing.
        let mut value = serde_json::json!({"authKey": "!secret.github_token"});
        let error =
            resolve_authorized_references(&mut value, &secrets(), &Default::default()).unwrap_err();
        assert!(error.to_string().contains("ui.secrets.unauthorized: github_token"));
        assert_eq!(value["authKey"], "!secret.github_token");
    }

    #[test]
    fn granted_reference_resolves() {
        let mut value = serde_json::json!({
            "authKey": "!secret.github_token",
            "header": "Bearer !secret.github_token",
            "nested": "{\"key\":\"!secret.github_token\"}",
        });
        let grants: std::collections::BTreeSet<String> =
            ["github_token".to_owned()].into_iter().collect();
        resolve_authorized_references(&mut value, &secrets(), &grants).unwrap();
        assert_eq!(value["authKey"], "s3cret");
        assert_eq!(value["header"], "Bearer s3cret");
        assert!(value["nested"].as_str().unwrap().contains("s3cret"));
    }

    #[test]
    fn granted_but_missing_secret_fails_closed() {
        let mut value = serde_json::json!({"authKey": "!secret.absent"});
        let grants: std::collections::BTreeSet<String> =
            ["absent".to_owned()].into_iter().collect();
        let error = resolve_authorized_references(&mut value, &secrets(), &grants).unwrap_err();
        assert!(error.to_string().contains("ui.secrets.missing: absent"));
    }

    #[test]
    fn state_resolution_leaves_ungranted_reference_literal() {
        let mut value = serde_json::json!({"try": "!secret.github_token"});
        resolve_plugin_references(&mut value, &secrets(), &Default::default(), 0).unwrap();
        assert_eq!(value["try"], "!secret.github_token");
    }
}
