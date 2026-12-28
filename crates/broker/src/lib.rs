//! Browser I/O and ownership of the unlocked vault and encrypted provider credentials.
//!
//! The agent/UI receive non-secret settings, streams and operation results, not a credential
//! getter. Decrypted credentials nevertheless pass through browser JS Headers or the extension
//! proxy during requests. This is encrypted persistence, not isolation from same-page malicious JS.
//! Broker and UI currently share one WASM; a separate credential-owning worker/origin is future
//! hardening. Dropping the last Broker drops its Vault and wipes the Rust-side DEK.

mod background;
mod budget;
mod documents;
pub use documents::document_bases;
pub mod chatgpt_oauth;
mod error;
mod fetch;
mod network;
mod plan;
#[cfg(target_arch = "wasm32")]
pub use plan::{browser_bridge, browser_controller_transport};
mod profiles;
mod remote;
mod security;
mod model_routes;
mod system_one;
pub use remote::{
    AcpServer, AcpServers, RemoteGoose, RemoteMcp, RemoteWorkspaceOptions, RpcConnection,
};
pub use security::{now_ms, rebind_backup_vault, set_document_locale, BackupRebind, UiPreferences};
mod provision;
pub use llm::catalog;
pub use profiles::{Profile, Profiles};
mod storage;
mod webauthn;

pub mod dirfs;
pub mod drop;
pub mod fsa;
pub mod idb;
pub mod opfs;
pub mod text_file;

use vault::{RecoveryKey, Sealed, Vault, VaultFile};
use zeroize::Zeroizing;

pub use error::BrokerError;
pub use fetch::is_proxy_scheme_url;
#[cfg(target_arch = "wasm32")]
pub use fetch::rpc_fetch;
pub use fetch::{authorize_browser_origin, authorize_network, ByteStream};
pub use llm::{ChatMessage, ProviderConfig, ProviderKind, Role};

pub const STORAGE_KEY: &str = "wasm-agent/vault/v1";
pub(crate) const BLOB_CONFIG: &str = "provider_config";
pub(crate) const BLOB_API_KEY: &str = "api_key";

#[cfg(target_arch = "wasm32")]
fn proxy_request(req: &llm::HttpRequest, method: &str, stream: bool) -> serde_json::Value {
    let headers: Vec<_> = req.headers.iter().map(|h| (h.name, &h.value)).collect();
    serde_json::json!({"route":"provider", "url":req.url, "method":method,
        "headers":headers, "body":String::from_utf8_lossy(&req.body), "stream":stream})
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Boot {
    /// No vault in this browser profile yet.
    NeedSetup,
    /// A vault exists; it must be unlocked.
    Locked,
}

pub fn boot() -> Result<Boot, BrokerError> {
    Ok(if storage::get(STORAGE_KEY)?.is_some() {
        Boot::Locked
    } else {
        Boot::NeedSetup
    })
}

/// An unlocked session. Dropping it wipes the DEK (see `vault::Vault`).
pub struct Broker {
    vault: Vault,
    cfg: ProviderConfig,
    api_key_blob: Sealed,
    profile_id: String,
    progress: std::sync::Mutex<Vec<futures::channel::mpsc::UnboundedSender<String>>>,
    #[cfg_attr(not(target_arch = "wasm32"), allow(dead_code))]
    plan_lock: futures::lock::Mutex<()>,
    chat_options: std::sync::Mutex<Option<ProviderConfig>>,
    background_plan: Option<background::PlanCapability>,
    credential_update: std::sync::Mutex<Option<String>>,
    key_budget: std::sync::Mutex<Option<budget::KeyBudget>>,
}

impl Broker {
    /// Construct a vault for a backup without exposing unselected settings.
    /// Its key slots are retained so encrypted session records remain readable.
    pub fn backup_vault(&self, include_settings: bool) -> Result<String, BrokerError> {
        let (file, _) = self.profile_file()?;
        Ok(self.backup_vault_file(file, include_settings)?.to_json()?)
    }

    /// Backup payload vault plus the backup code that seals the envelope.
    /// With settings included, the payload vault carries a one-time slot
    /// wrapping the DEK under the backup code, so the importing device can
    /// prove the code cryptographically (AEAD unwrap) and rebind its own
    /// passkey without the original device's passkey or recovery key.
    /// Without settings the DEK is not exposed to the backup code: the
    /// payload blobs are placeholders and no slot is added.
    pub fn prepare_backup_vault(
        &self,
        include_settings: bool,
    ) -> Result<(String, zeroize::Zeroizing<String>), BrokerError> {
        let (file, _) = self.profile_file()?;
        let mut file = self.backup_vault_file(file, include_settings)?;
        let key = vault::RecoveryKey::generate()?;
        if include_settings {
            file.slots
                .push(self.vault.add_recovery_slot_with_key(&key, b"backup")?);
        }
        Ok((file.to_json()?, key.to_display()))
    }

    fn backup_vault_file(
        &self,
        mut file: VaultFile,
        include_settings: bool,
    ) -> Result<VaultFile, BrokerError> {
        // Pending handoffs refer to non-portable service worker capabilities.
        file.blobs.remove("local_background_handoffs");
        if !include_settings {
            file.blobs.clear();
            let mut placeholder = ProviderConfig::new(ProviderKind::OpenAi, "auto");
            placeholder.requires_auth = false;
            file.blobs.insert(
                BLOB_CONFIG.into(),
                self.vault
                    .seal(BLOB_CONFIG, &serde_json::to_vec(&placeholder)?)?,
            );
            file.blobs
                .insert(BLOB_API_KEY.into(), self.vault.seal(BLOB_API_KEY, b"")?);
        }
        Ok(file)
    }
    fn from_unlocked(vault: Vault, file: &VaultFile) -> Result<Self, BrokerError> {
        let profiles = profiles::load(&vault, file)?;
        let cfg_blob = file
            .blobs
            .get(BLOB_CONFIG)
            .ok_or(BrokerError::Corrupt("provider_config blob missing"))?;
        let cfg: ProviderConfig = serde_json::from_slice(&vault.open(BLOB_CONFIG, cfg_blob)?)?;
        let api_key_blob = file
            .blobs
            .get(BLOB_API_KEY)
            .cloned()
            .ok_or(BrokerError::Corrupt("api_key blob missing"))?;
        Ok(Self {
            vault,
            cfg,
            api_key_blob,
            profile_id: profiles.active,
            progress: std::sync::Mutex::new(Vec::new()),
            plan_lock: futures::lock::Mutex::new(()),
            chat_options: std::sync::Mutex::new(None),
            background_plan: None,
            credential_update: Default::default(),
            key_budget: Default::default(),
        })
    }

    #[cfg(target_arch = "wasm32")]
    pub fn from_background_provider(source: &str) -> Result<Self, BrokerError> {
        let (cfg, key, background_plan) = match serde_json::from_str::<(
            ProviderConfig,
            Zeroizing<String>,
            background::PlanCapability,
        )>(source)
        {
            Ok((cfg, key, capability)) => (cfg, key, Some(capability)),
            Err(_) => {
                let (cfg, key) =
                    serde_json::from_str::<(ProviderConfig, Zeroizing<String>)>(source)?;
                (cfg, key, None)
            }
        };
        Self::validate_background_provider(&cfg)?;
        if cfg.kind == ProviderKind::ChatGptPlan && background_plan.is_none() {
            return Err(BrokerError::Agent("BG_LOGIN_REQUIRED".into()));
        }
        let vault = Vault::generate()?;
        let api_key_blob = vault.seal(BLOB_API_KEY, key.as_bytes())?;
        Ok(Self {
            vault,
            cfg,
            api_key_blob,
            profile_id: String::new(),
            progress: Default::default(),
            plan_lock: Default::default(),
            chat_options: Default::default(),
            background_plan,
            credential_update: Default::default(),
            key_budget: Default::default(),
        })
    }

    #[cfg(target_arch = "wasm32")]
    fn validate_background_provider(config: &ProviderConfig) -> Result<(), BrokerError> {
        config.validate()?;
        Ok(())
    }

    /// Non-secret provider settings (kind / base URL / model) for display.
    pub fn config(&self) -> &ProviderConfig {
        &self.cfg
    }

    pub fn current_config(&self) -> ProviderConfig {
        self.chat_options
            .lock()
            .unwrap()
            .clone()
            .unwrap_or_else(|| self.cfg.clone())
    }

    pub fn set_chat_options(
        &self,
        model: String,
        effort: Option<String>,
    ) -> Result<(), BrokerError> {
        self.set_model_selection(model, effort, None)
    }
    pub fn set_model_selection(
        &self,
        model: String,
        effort: Option<String>,
        context: Option<usize>,
    ) -> Result<(), BrokerError> {
        let mut cfg = self.current_config();
        if model != cfg.model {
            cfg.context_limit = None;
        }
        cfg.context_limit = context.or(cfg.context_limit);
        cfg.model = model;
        cfg.reasoning_effort = effort;
        self.save_provider(cfg.clone(), String::new())?;
        *self.chat_options.lock().unwrap() = Some(cfg);
        Ok(())
    }

    fn profile_file(&self) -> Result<(VaultFile, Profiles), BrokerError> {
        let mut file = load_file()?;
        self.vault.open(
            BLOB_API_KEY,
            file.blobs
                .get(BLOB_API_KEY)
                .ok_or(BrokerError::Corrupt("provider key"))?,
        )?;
        let profiles = profiles::migrate(&self.vault, &mut file)?;
        if profiles.active != self.profile_id {
            return Err(BrokerError::Web("設定已在其他分頁切換，請重新解鎖".into()));
        }
        Ok((file, profiles))
    }
    pub fn profiles(&self) -> Result<Profiles, BrokerError> {
        Ok(self.profile_file()?.1)
    }
    pub fn save_provider(&self, cfg: ProviderConfig, secret: String) -> Result<(), BrokerError> {
        let name = self
            .profiles()?
            .entries
            .into_iter()
            .find(|p| p.id == self.profile_id)
            .unwrap()
            .name;
        self.save_named_provider(&name, cfg, secret)
    }
    pub fn save_named_provider(
        &self,
        name: &str,
        cfg: ProviderConfig,
        secret: String,
    ) -> Result<(), BrokerError> {
        self.update_provider(&self.profile_id, name, cfg, secret)
    }
    /// Export only the current provider. Login sessions and grants are local.
    pub fn provider_archive(&self) -> Result<(String, Zeroizing<String>), BrokerError> {
        let (file, profiles) = self.profile_file()?;
        let cfg = self.read_provider_config(&file, &profiles.active)?;
        if cfg.kind == ProviderKind::ChatGptPlan {
            return Err(BrokerError::Corrupt("subscription login is device-local"));
        }
        let key = profiles::secret_key(&profiles.active);
        let secret = self.vault.open(&key, &file.blobs[&key])?;
        let value = std::str::from_utf8(&secret)
            .map_err(|_| BrokerError::Corrupt("provider credential"))?;
        let bytes = Zeroizing::new(serde_json::to_vec(&("provider/v1", cfg, value))?);
        Ok(vault::backup::seal(&bytes)?)
    }

    /// Never replace or activate a provider received from another device.
    pub fn import_provider_archive(&self, archive: &str, code: &str) -> Result<(), BrokerError> {
        let bytes = vault::backup::open(archive, code)?;
        let (kind, cfg, secret): (String, ProviderConfig, String) = serde_json::from_slice(&bytes)?;
        let secret = Zeroizing::new(secret);
        if kind != "provider/v1" || cfg.kind == ProviderKind::ChatGptPlan {
            return Err(BrokerError::Corrupt("unsupported provider archive"));
        }
        let (mut file, mut profiles) = self.profile_file()?;
        let id: String = vault::random_bytes::<16>()?.iter().map(|b| format!("{b:02x}")).collect();
        let name = format!("Sync · {}", cfg.model);
        profiles.entries.push(Profile { id: id.clone(), name: name.clone() });
        profiles::put(&self.vault, &mut file, &mut profiles, &id, &name, &cfg, &secret)?;
        storage::set(STORAGE_KEY, &file.to_json()?)?;
        Ok(())
    }

    pub fn provider_config(&self, id: &str) -> Result<ProviderConfig, BrokerError> {
        let (file, _) = self.profile_file()?;
        self.read_provider_config(&file, id)
    }
    fn read_provider_config(
        &self,
        file: &VaultFile,
        id: &str,
    ) -> Result<ProviderConfig, BrokerError> {
        let key = profiles::config_key(id);
        Ok(serde_json::from_slice(
            &self.vault.open(
                &key,
                file.blobs
                    .get(&key)
                    .ok_or(BrokerError::Corrupt("unknown profile"))?,
            )?,
        )?)
    }
    pub fn update_provider(
        &self,
        id: &str,
        name: &str,
        cfg: ProviderConfig,
        secret: String,
    ) -> Result<(), BrokerError> {
        let (mut file, mut profiles) = self.profile_file()?;
        let original = self.read_provider_config(&file, id)?;
        let mut secret = Zeroizing::new(secret);
        if secret.is_empty() && cfg.kind == original.kind && cfg.base_url == original.base_url {
            let key = profiles::secret_key(id);
            *secret = String::from_utf8(
                self.vault
                    .open(
                        &key,
                        file.blobs
                            .get(&key)
                            .ok_or(BrokerError::Corrupt("provider key"))?,
                    )?
                    .to_vec(),
            )
            .map_err(|_| BrokerError::Corrupt("provider credential"))?;
        }
        profiles::put(
            &self.vault,
            &mut file,
            &mut profiles,
            id,
            name,
            &cfg,
            &secret,
        )?;
        storage::set(STORAGE_KEY, &file.to_json()?)?;
        Ok(())
    }
    pub fn add_profile(
        &self,
        name: &str,
        cfg: ProviderConfig,
        secret: String,
    ) -> Result<(), BrokerError> {
        let secret = Zeroizing::new(secret);
        let (mut file, mut profiles) = self.profile_file()?;
        let id: String = vault::random_bytes::<16>()?
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        profiles.entries.push(Profile {
            id: id.clone(),
            name: name.into(),
        });
        if cfg.decision_api.is_none() {
            profiles.active = id.clone();
        }
        profiles::put(
            &self.vault,
            &mut file,
            &mut profiles,
            &id,
            name,
            &cfg,
            &secret,
        )?;
        storage::set(STORAGE_KEY, &file.to_json()?)?;
        Ok(())
    }
    pub fn select_profile(&self, id: &str, set_default: bool) -> Result<(), BrokerError> {
        let (mut file, mut profiles) = self.profile_file()?;
        if !profiles.entries.iter().any(|p| p.id == id) {
            return Err(BrokerError::Corrupt("unknown profile"));
        }
        if set_default {
            profiles.default = id.into();
        }
        profiles.active = id.into();
        profiles::save(&self.vault, &mut file, &profiles)?;
        storage::set(STORAGE_KEY, &file.to_json()?)?;
        Ok(())
    }
    pub async fn delete_profile(&self, id: &str) -> Result<(), BrokerError> {
        let _guard = self.plan_lock.lock().await;
        #[cfg(target_arch = "wasm32")]
        let _origin = plan::origin_lock().await?;
        let expected = storage::get(STORAGE_KEY)?.ok_or(BrokerError::NotInitialized)?;
        let (mut file, mut profiles) = self.profile_file()?;
        profiles::remove(&self.vault, &mut file, &mut profiles, id)?;
        let (path, _) = Self::plan_location(id, "credential");
        opfs::delete(&path).await?;
        let (path, _) = Self::plan_location(id, "host");
        opfs::delete(&path).await?;
        if storage::get(STORAGE_KEY)?.as_deref() != Some(expected.as_str()) {
            return Err(BrokerError::Web(
                "設定已在其他分頁變更，請重新載入後再刪除".into(),
            ));
        }
        storage::set(STORAGE_KEY, &file.to_json()?)?;
        Ok(())
    }

    /// Decrypt the key, build the request, and hand back a request that wipes
    /// its secret headers on drop. Split out from [`chat`](Self::chat) so it can
    /// be tested without a browser.
    pub fn prepare(&self, history: &[ChatMessage]) -> Result<llm::HttpRequest, BrokerError> {
        let key = self.vault.open(BLOB_API_KEY, &self.api_key_blob)?;
        let key = std::str::from_utf8(&key)
            .map_err(|_| BrokerError::Corrupt("api key is not valid UTF-8"))?;
        Ok(llm::build_request(&self.current_config(), history, key)?)
    }

    /// Open a streaming request whose JSON body the caller built (goose wire format). The key is
    /// decrypted only for this call; the request, and with it the Rust-side key copy, is wiped
    /// as soon as the response headers arrive.
    pub fn progress_events(&self) -> futures::channel::mpsc::UnboundedReceiver<String> {
        let (tx, rx) = futures::channel::mpsc::unbounded();
        self.progress.lock().unwrap().push(tx);
        rx
    }
    pub async fn open_stream(&self, body: &serde_json::Value) -> Result<ByteStream, BrokerError> {
        self.open_stream_for_model(body, None).await
    }
    /// A model override changes only this request; endpoint origin and credentials stay owned here.
    pub async fn open_stream_for_model(
        &self,
        body: &serde_json::Value,
        model: Option<&str>,
    ) -> Result<ByteStream, BrokerError> {
        network::retry_before_headers(
            || self.open_stream_once(body, model),
            |state| {
                let message = state
                    .map(|(attempt, delay)| {
                        format!("第 {attempt} 次重試，等待 {:.1} 秒…", delay.as_secs_f64())
                    })
                    .unwrap_or_default();
                self.progress
                    .lock()
                    .unwrap()
                    .retain(|tx| tx.unbounded_send(message.clone()).is_ok());
            },
            network::sleep,
        )
        .await
    }
    fn request_config(&self, model: Option<&str>) -> Result<ProviderConfig, BrokerError> {
        let mut cfg = self.current_config();
        if cfg.decision_api.is_some() {
            return Err(BrokerError::Agent("ui.system_one.decision_as_chat".into()));
        }
        if let Some(model) = model {
            if cfg.model != model {
                cfg.context_limit = None;
            }
            cfg.model = model.into();
        }
        cfg.validate()?;
        Ok(cfg)
    }
    async fn open_stream_once(
        &self,
        body: &serde_json::Value,
        model: Option<&str>,
    ) -> Result<ByteStream, BrokerError> {
        if self.cfg.kind == ProviderKind::ChatGptPlan {
            return self.open_plan_stream(body).await;
        }
        let cfg = self.request_config(model)?;
        let key = self.vault.open(BLOB_API_KEY, &self.api_key_blob)?;
        let key = std::str::from_utf8(&key)
            .map_err(|_| BrokerError::Corrupt("api key is not valid UTF-8"))?;
        self.open_stream_with_config(body, &cfg, key).await
    }

    pub(crate) async fn open_stream_with_config(
        &self,
        body: &serde_json::Value,
        cfg: &ProviderConfig,
        key: &str,
    ) -> Result<ByteStream, BrokerError> {
        #[cfg(target_arch = "wasm32")]
        if cfg.extension_proxy {
            let req = llm::build_raw_request(cfg, body, key)?;
            let result = plan::bridge(
                if cfg.userscript_proxy {
                    "userscript"
                } else {
                    &cfg.extension_id
                },
                "http",
                &proxy_request(&req, "POST", true),
            )
            .await?;
            return ByteStream::from_bridge(result).map(|s| {
                if cfg.kind == ProviderKind::Responses {
                    s.require_plan_completion()
                } else {
                    s
                }
            });
        }
        let req = llm::build_raw_request(cfg, body, key)?;
        let opened = fetch::open_stream(&req).await?;
        opened
            .map(|stream| {
                *self.key_budget.lock().unwrap() = stream.key_budget;
                if cfg.kind == ProviderKind::Responses {
                    stream.require_plan_completion()
                } else {
                    stream
                }
            })
            .map_err(|(status, bytes, retry_after_ms)| {
                let message = llm::error_from_response(cfg.kind, status, &bytes)
                    .to_string()
                    .replace(key, "[redacted]");
                BrokerError::Http {
                    status,
                    retry_after_ms,
                    message,
                }
            })
    }

    /// Encrypt `plaintext` under the vault's data key. The label (`blob:<name>`) is bound into
    /// the AEAD, so a ciphertext stored under one name cannot be replayed under another.
    /// Pure (no browser), so it is unit-tested natively.
    pub fn seal_blob(&self, name: &str, plaintext: &[u8]) -> Result<String, BrokerError> {
        let label = format!("blob:{name}");
        let sealed = match self.background_plan.as_ref() {
            Some(background::PlanCapability::Direct {
                label: bound, key, ..
            }) if *bound == label => Vault::seal_purpose(key, &label, plaintext)?,
            _ => self.vault.seal(&label, plaintext)?,
        };
        Ok(serde_json::to_string(&sealed)?)
    }

    pub fn open_blob(&self, name: &str, json: &str) -> Result<Vec<u8>, BrokerError> {
        let sealed: Sealed = serde_json::from_str(json)?;
        let label = format!("blob:{name}");
        Ok(match self.background_plan.as_ref() {
            Some(background::PlanCapability::Direct {
                label: bound, key, ..
            }) if *bound == label => Vault::open_purpose(key, &label, &sealed)?.to_vec(),
            _ => self.vault.open(&label, &sealed)?.to_vec(),
        })
    }

    pub async fn model_catalog(&self) -> Result<Vec<catalog::ModelInfo>, BrokerError> {
        let cfg = self.current_config();
        if cfg.kind == ProviderKind::ChatGptPlan {
            return Ok(self
                .plan_model_names()
                .await?
                .iter()
                .map(|n| catalog::model_info(cfg.kind, n))
                .collect());
        }
        let key = self.vault.open(BLOB_API_KEY, &self.api_key_blob)?;
        let key = std::str::from_utf8(&key).map_err(|_| BrokerError::Corrupt("provider key"))?;
        let mut all = Vec::new();
        let mut page = None;
        let mut seen = std::collections::HashSet::new();
        for _ in 0..100 {
            let req = llm::models_request(&cfg, key, page.as_deref())?;
            #[cfg(target_arch = "wasm32")]
            if cfg.extension_proxy {
                let result = plan::bridge(
                    if cfg.userscript_proxy {
                        "userscript"
                    } else {
                        &cfg.extension_id
                    },
                    "http",
                    &proxy_request(&req, "GET", false),
                )
                .await?;
                let text = Zeroizing::new(
                    result
                        .as_string()
                        .ok_or(BrokerError::Corrupt("model catalog proxy response"))?,
                );
                let (models, next) = catalog::parse_models(cfg.kind, text.as_bytes())?;
                all.extend(models);
                match next {
                    Some(cursor) if seen.insert(cursor.clone()) => {
                        page = Some(cursor);
                        continue;
                    }
                    Some(_) => return Err(BrokerError::Corrupt("model catalog pagination cycle")),
                    None => {
                        all.sort_by(|a, b| a.name.cmp(&b.name));
                        all.dedup_by(|a, b| a.name == b.name);
                        return Ok(all);
                    }
                }
            }
            let (status, body) = fetch::send_method(&req, "GET").await.map_err(|_| {
                BrokerError::Web("模型查詢失敗（網路、逾時或 CORS）；仍可手動輸入模型".into())
            })?;
            if !(200..300).contains(&status) {
                return Err(BrokerError::Web(format!(
                    "模型查詢 HTTP {status}；仍可手動輸入模型"
                )));
            }
            let (models, next) = catalog::parse_models(cfg.kind, &body)?;
            all.extend(models);
            match next {
                None => {
                    all.sort_by(|a, b| a.name.cmp(&b.name));
                    all.dedup_by(|a, b| a.name == b.name);
                    return Ok(all);
                }
                Some(next) if seen.insert(next.clone()) => page = Some(next),
                _ => return Err(BrokerError::Corrupt("model catalog pagination cycle")),
            }
        }
        Err(BrokerError::Web("模型清單超過分頁上限".into()))
    }

    /// One non-streaming chat turn.
    pub async fn chat(&self, history: &[ChatMessage]) -> Result<String, BrokerError> {
        let req = self.prepare(history)?;
        #[cfg(target_arch = "wasm32")]
        if self.cfg.extension_proxy {
            let value = plan::bridge(
                if self.cfg.userscript_proxy {
                    "userscript"
                } else {
                    &self.cfg.extension_id
                },
                "http",
                &proxy_request(&req, "POST", false),
            )
            .await?;
            let text = Zeroizing::new(
                value
                    .as_string()
                    .ok_or(BrokerError::Corrupt("provider proxy response"))?,
            );
            return Ok(llm::parse_response(self.cfg.kind, 200, text.as_bytes())?);
        }
        let (status, body) = fetch::send(&req).await?;
        drop(req); // wipe the Rust-side copy of the key before parsing
        Ok(llm::parse_response(self.cfg.kind, status, &body)?)
    }
}

pub struct Setup {
    pub broker: Broker,
    /// Show once, ask the user to write it down. The only way back in if every
    /// passkey is lost.
    pub recovery_key: Zeroizing<String>,
    /// false = this authenticator can't do PRF, so the vault opens with the recovery key only.
    pub passkey_enabled: bool,
}

/// First-run setup: create a passkey, derive the KEK from its PRF output,
/// generate a fresh DEK, seal config + API key, persist the ciphertext.
pub async fn setup(cfg: ProviderConfig, api_key: String) -> Result<Setup, BrokerError> {
    setup_named(cfg, api_key, "原有設定".into()).await
}

pub async fn setup_named(
    cfg: ProviderConfig,
    api_key: String,
    name: String,
) -> Result<Setup, BrokerError> {
    setup_with_unlock(cfg, api_key, name, true).await
}

pub async fn setup_with_unlock(
    cfg: ProviderConfig,
    api_key: String,
    name: String,
    enroll: bool,
) -> Result<Setup, BrokerError> {
    let api_key = Zeroizing::new(api_key);
    cfg.validate()?;
    cfg.validate_secret(&api_key)?;
    if name.trim().is_empty() {
        return Err(BrokerError::Corrupt("profile name is empty"));
    }
    if storage::get(STORAGE_KEY)?.is_some() {
        return Err(BrokerError::AlreadyInitialized);
    }

    let prf_salt = vault::random_bytes::<32>()?;

    // Try the passkey path. If this authenticator can't give a PRF on create *and* on get
    // (e.g. Microsoft Password Manager: PRF on create only), fall back to recovery-key-only
    // instead of storing a vault the passkey could never reopen. Nothing is persisted before
    // this decision, so a failure leaves no trace.
    let (passkey, diagnostic) = if enroll {
        match enroll_passkey(&prf_salt).await {
            Ok(p) => (Some(p), None),
            Err(
                e @ (BrokerError::PrfMissing(_)
                | BrokerError::PrfUnsupported
                | BrokerError::PrfInconsistent),
            ) => (None, Some(e.to_string())),
            // No authenticator, the user dismissed the passkey prompt, the origin
            // is an IP address, or WebAuthn is unavailable in this context: the
            // passkey path cannot run here at all, so fall back to the existing
            // recovery-key-only vault instead of failing first-run setup.
            Err(BrokerError::Web(msg))
                if msg.starts_with("NotAllowedError")
                    || msg == "create: NotAllowedError"
                    || msg == "get: NotAllowedError"
                    || msg.contains("Passkey 不能在 IP 位址")
                    || msg.contains("WebAuthn is unavailable") =>
            {
                (None, Some(msg))
            }
            Err(e) => return Err(e),
        }
    } else {
        // Explicit key-only selection is independent of WebAuthn availability.
        (None, None)
    };

    // Downgrading to recovery-only is a security-relevant choice (every
    // future unlock types the bearer recovery key, with no origin-bound
    // passkey), so it needs an explicit confirmation, not just a status
    // line after the fact. Nothing is persisted yet, so declining here
    // leaves no vault behind.
    if let Some(reason) = diagnostic.filter(|reason| !confirm_recovery_only(reason)) {
        return Err(BrokerError::Web(format!(
            "Vault creation cancelled: recovery-key-only unlock was not confirmed. {reason}"
        )));
    }

    let provision::Provisioned {
        vault,
        mut file,
        recovery,
    } = match &passkey {
        Some((cred_id, prf)) => provision::provision(&cfg, &api_key, prf_salt, cred_id, prf)?,
        None => provision::provision_recovery_only(&cfg, &api_key, prf_salt)?,
    };
    let mut profiles = profiles::migrate(&vault, &mut file)?;
    profiles.entries[0].name = name.trim().chars().take(80).collect();
    profiles::save(&vault, &mut file, &profiles)?;
    storage::set(STORAGE_KEY, &file.to_json()?)?;

    Ok(Setup {
        broker: Broker::from_unlocked(vault, &file)?,
        recovery_key: recovery.to_display(),
        passkey_enabled: passkey.is_some(),
    })
}

/// Explicit user confirmation before creating a recovery-key-only vault.
/// In the browser this is a blocking confirm dialog; declining aborts setup
/// before anything is persisted.
fn confirm_recovery_only(reason: &str) -> bool {
    let message = "Passkey 無法在此裝置/位址使用。將建立只能用復原金鑰解鎖的 Vault：之後每次解鎖都要輸入復原金鑰，且沒有 Passkey 的 origin 綁定防釣魚保護。確定要繼續嗎？\n\nPasskey is unavailable on this device/address. This will create a vault that can only be unlocked with the recovery key: every unlock will require typing it, without the passkey's origin-bound anti-phishing protection. Continue?";
    match web_sys::window() {
        Some(window) => window
            .confirm_with_message(&format!("{message}\n\n{reason}"))
            .unwrap_or(false),
        // No window (native tests): there is no user to ask and no vault UI.
        None => true,
    }
}

/// Create a passkey and prove a later plain get() returns the same PRF.
async fn enroll_passkey(
    prf_salt: &[u8; 32],
) -> Result<(Vec<u8>, Zeroizing<[u8; 32]>), BrokerError> {
    let (cred_id, created_prf) = webauthn::create_passkey(prf_salt).await?;
    let (used_id, prf_output) = webauthn::prf_get(std::slice::from_ref(&cred_id), prf_salt).await?;
    if used_id != cred_id {
        return Err(BrokerError::PrfInconsistent);
    }
    if let Some(created) = &created_prf {
        if created[..] != prf_output[..] {
            return Err(BrokerError::PrfInconsistent);
        }
    }
    Ok((cred_id, prf_output))
}

/// Does the stored vault have a passkey slot (i.e. is passkey unlock even an option)?
pub fn has_passkey() -> bool {
    load_file()
        .map(|f| !f.passkey_ids().is_empty())
        .unwrap_or(false)
}

fn load_file() -> Result<VaultFile, BrokerError> {
    let json = storage::get(STORAGE_KEY)?.ok_or(BrokerError::NotInitialized)?;
    Ok(VaultFile::from_json(&json)?)
}

/// Unlock with any registered passkey.
pub async fn unlock_with_passkey() -> Result<Broker, BrokerError> {
    let file = load_file()?;
    let ids = file.passkey_ids();
    if ids.is_empty() {
        return Err(BrokerError::Corrupt("no passkey slot"));
    }
    let (cred_id, prf) = webauthn::prf_get(&ids, &file.prf_salt_bytes()).await?;
    let slot = file
        .passkey_slot(&cred_id)
        .ok_or(BrokerError::UnknownCredential)?;
    Broker::from_unlocked(Vault::unlock_passkey(slot, &prf)?, &file)
}

/// Unlock with the recovery key (no passkey needed). Every recovery slot
/// is tried: a vault imported without passkey rebinding keeps its backup
/// slot, so the backup code itself unlocks it.
pub fn unlock_with_recovery(text: &str) -> Result<Broker, BrokerError> {
    let file = load_file()?;
    let key = RecoveryKey::parse(text)?;
    let mut slots = file.recovery_slots().peekable();
    if slots.peek().is_none() {
        return Err(BrokerError::Corrupt("no recovery slot"));
    }
    let mut last = None;
    for slot in slots {
        match Vault::unlock_recovery(slot, &key) {
            Ok(vault) => return Broker::from_unlocked(vault, &file),
            Err(e) => last = Some(e),
        }
    }
    Err(last.expect("at least one recovery slot").into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provision::provision;
    use vault::random_bytes;

    const SECRET: &str = "sk-ant-PLAINTEXT-MARKER-123";

    #[test]
    fn oauth_credentials_and_host_identity_are_ciphertext_and_bound_to_their_purpose() {
        let (p, _, _) = provisioned();
        let broker = Broker::from_unlocked(p.vault, &p.file).unwrap();
        let credentials = br#"{"access_token":"ACCESS-MARKER","refresh_token":"REFRESH-MARKER","client_id":"CLIENT-MARKER","host_id":"HOST-MARKER"}"#;
        let label = "provider/chatgpt-plan/credential";
        let encrypted = broker.seal_blob(label, credentials).unwrap();
        for marker in [
            "ACCESS-MARKER",
            "REFRESH-MARKER",
            "CLIENT-MARKER",
            "HOST-MARKER",
        ] {
            assert!(!encrypted.contains(marker));
        }
        assert_eq!(broker.open_blob(label, &encrypted).unwrap(), credentials);
        assert!(broker
            .open_blob("provider/chatgpt-plan/host", &encrypted)
            .is_err());
        let (other, _, _) = provisioned();
        let other = Broker::from_unlocked(other.vault, &other.file).unwrap();
        assert!(other.open_blob(label, &encrypted).is_err());
    }

    fn anthropic_cfg() -> ProviderConfig {
        let mut c = ProviderConfig::new(ProviderKind::Anthropic, "some-model");
        c.base_url = "https://llm.internal.example/".into();
        c
    }

    /// Simulates what `setup()` does after the passkey ceremony, with a fake PRF.
    fn provisioned() -> (provision::Provisioned, [u8; 32], Vec<u8>) {
        let prf = random_bytes::<32>().unwrap();
        let cred = b"cred-id".to_vec();
        let p = provision(
            &anthropic_cfg(),
            SECRET,
            random_bytes::<32>().unwrap(),
            &cred,
            &prf,
        )
        .unwrap();
        (p, prf, cred)
    }

    #[test]
    fn session_only_backup_keeps_session_key_but_excludes_provider_secrets() {
        let (p, _, _) = provisioned();
        let session = p.vault.seal("blob:index", b"session-index").unwrap();
        let recovery = p.recovery.to_display();
        let broker = Broker::from_unlocked(p.vault, &p.file).unwrap();
        let file = broker.backup_vault_file(p.file, false).unwrap();
        assert_eq!(file.blobs.len(), 2);
        let restored = Vault::unlock_recovery(
            file.recovery_slot().unwrap(),
            &RecoveryKey::parse(&recovery).unwrap(),
        )
        .unwrap();
        assert_eq!(
            &*restored.open("blob:index", &session).unwrap(),
            b"session-index"
        );
        assert_eq!(
            &*restored
                .open(BLOB_API_KEY, &file.blobs[BLOB_API_KEY])
                .unwrap(),
            b""
        );
        let config: ProviderConfig = serde_json::from_slice(
            &restored
                .open(BLOB_CONFIG, &file.blobs[BLOB_CONFIG])
                .unwrap(),
        )
        .unwrap();
        assert_eq!(config.kind, ProviderKind::OpenAi);
        assert!(!config.requires_auth);
        Broker::from_unlocked(restored, &file).unwrap();
    }

    #[test]
    fn passkey_unlock_then_prepare_uses_the_real_key() {
        let (p, prf, cred) = provisioned();
        // Round-trip through JSON like a reload would.
        let file = VaultFile::from_json(&p.file.to_json().unwrap()).unwrap();
        let vault = Vault::unlock_passkey(file.passkey_slot(&cred).unwrap(), &prf).unwrap();
        let broker = Broker::from_unlocked(vault, &file).unwrap();

        assert_eq!(broker.config().model, "some-model");
        let req = broker.prepare(&[ChatMessage::user("hi")]).unwrap();
        assert_eq!(req.url, "https://llm.internal.example/v1/messages");
        let key_header = req.headers.iter().find(|h| h.name == "x-api-key").unwrap();
        assert_eq!(key_header.value, SECRET);
    }

    #[test]
    fn recovery_unlock_reaches_the_same_data() {
        let (p, _, _) = provisioned();
        let shown = p.recovery.to_display();
        let file = p.file;
        let key = RecoveryKey::parse(&shown).unwrap();
        let vault = Vault::unlock_recovery(file.recovery_slot().unwrap(), &key).unwrap();
        let broker = Broker::from_unlocked(vault, &file).unwrap();
        assert!(broker.prepare(&[ChatMessage::user("hi")]).is_ok());
    }

    #[test]
    fn persisted_json_has_neither_key_nor_provider_details_in_clear() {
        let (p, _, _) = provisioned();
        let json = p.file.to_json().unwrap();
        assert!(!json.contains(SECRET));
        assert!(!json.contains("PLAINTEXT-MARKER"));
        assert!(!json.contains("llm.internal.example"));
        assert!(!json.contains("some-model"));
    }

    #[test]
    fn wrong_passkey_output_cannot_open_the_vault() {
        let (p, _, cred) = provisioned();
        let wrong = random_bytes::<32>().unwrap();
        assert!(Vault::unlock_passkey(p.file.passkey_slot(&cred).unwrap(), &wrong).is_err());
    }

    #[test]
    fn swapped_blob_is_rejected() {
        // Put the config ciphertext where the API key ciphertext should be.
        let (mut p, _, _) = provisioned();
        let cfg_blob = p.file.blobs[BLOB_CONFIG].clone();
        p.file.blobs.insert(BLOB_API_KEY.into(), cfg_blob);
        assert!(Broker::from_unlocked(p.vault, &p.file).is_err());
    }

    #[test]
    fn two_users_of_the_same_binary_get_unrelated_vaults() {
        let (a, _, _) = provisioned();
        let (b, _, _) = provisioned();
        // Same plaintext key, same code: ciphertext and wrapped DEKs still differ.
        assert_ne!(a.file.blobs[BLOB_API_KEY], b.file.blobs[BLOB_API_KEY]);
        assert_ne!(a.file.slots[0].wrapped, b.file.slots[0].wrapped);
        // And one user's vault object cannot read the other's blobs.
        assert!(b
            .vault
            .open(BLOB_API_KEY, &a.file.blobs[BLOB_API_KEY])
            .is_err());
    }

    #[test]
    fn recovery_only_vault_has_no_passkey_slot_but_unlocks() {
        let p = provision::provision_recovery_only(
            &anthropic_cfg(),
            SECRET,
            random_bytes::<32>().unwrap(),
        )
        .unwrap();
        assert!(p.file.passkey_ids().is_empty());
        let key = RecoveryKey::parse(&p.recovery.to_display()).unwrap();
        let v = Vault::unlock_recovery(p.file.recovery_slot().unwrap(), &key).unwrap();
        assert!(Broker::from_unlocked(v, &p.file)
            .unwrap()
            .prepare(&[ChatMessage::user("hi")])
            .is_ok());
    }

    #[test]
    fn per_request_google_worker_model_changes_url_without_mutating_profile() {
        let (p, _, _) = provisioned();
        let broker = Broker::from_unlocked(p.vault, &p.file).unwrap();
        let before = broker.current_config();
        let mut cfg = broker.request_config(Some("worker-gemini")).unwrap();
        assert_eq!(cfg.model, "worker-gemini");
        assert_eq!(broker.current_config().model, before.model);
        cfg.kind = ProviderKind::Google;
        cfg.base_url = ProviderKind::Google.default_base_url().into();
        let request = llm::build_raw_request(&cfg, &serde_json::json!({}), "fake").unwrap();
        assert!(request
            .url
            .contains("/models/worker-gemini:streamGenerateContent"));
        assert!(broker.request_config(Some("")).is_err());
    }
    #[test]
    fn session_blob_roundtrip_is_ciphertext_and_bound_to_its_name() {
        let (p, _, _) = provisioned();
        let broker = Broker::from_unlocked(p.vault, &p.file).unwrap();
        let json = broker
            .seal_blob("session-1", "我叫小明 SECRET-CHAT".as_bytes())
            .unwrap();
        assert!(!json.contains("SECRET-CHAT") && !json.contains("小明"));
        assert_eq!(
            broker.open_blob("session-1", &json).unwrap(),
            "我叫小明 SECRET-CHAT".as_bytes()
        );
        // Same ciphertext presented under another name must not open.
        assert!(broker.open_blob("session-2", &json).is_err());
        // Tampering is detected.
        let tampered = json.replacen('A', "B", 1);
        if tampered != json {
            assert!(broker.open_blob("session-1", &tampered).is_err());
        }
    }

    #[test]
    fn another_vault_cannot_open_a_session_blob() {
        let (a, _, _) = provisioned();
        let (b, _, _) = provisioned();
        let ba = Broker::from_unlocked(a.vault, &a.file).unwrap();
        let bb = Broker::from_unlocked(b.vault, &b.file).unwrap();
        let json = ba.seal_blob("s", b"hello").unwrap();
        assert!(bb.open_blob("s", &json).is_err());
    }

    #[test]
    fn provision_rejects_bad_inputs() {
        let prf = random_bytes::<32>().unwrap();
        let salt = random_bytes::<32>().unwrap();
        assert!(provision(&anthropic_cfg(), "bad key with spaces\n", salt, b"c", &prf).is_err());
        let mut cfg = anthropic_cfg();
        cfg.base_url = "http://remote.example.com".into();
        assert!(provision(&cfg, "k", salt, b"c", &prf).is_err());
    }
}
