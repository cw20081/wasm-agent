//! Links from local sessions to staged service-worker work, sealed by the vault.
use crate::{BLOB_API_KEY, Broker, BrokerError, STORAGE_KEY, storage};
use std::collections::BTreeMap;

const PENDING: &str = "local_background_handoffs";

// A capability for the provider credential blob only; excludes the vault DEK,
// session keys, API keys of other profiles and OAuth host-identity key.
#[derive(serde::Serialize, serde::Deserialize)]
#[serde(untagged)]
pub(crate) enum PlanCapability {
    Direct {
        path: String,
        label: String,
        key: zeroize::Zeroizing<[u8; 32]>,
    },
    /// Credential JSON sealed by the extension custodian (tier A) or held
    /// in service-worker memory only (tier B/C). Refresh happens in the
    /// executor; a rotated credential is returned to the custodian.
    Custodian {
        credential: zeroize::Zeroizing<String>,
        path: String,
        label: String,
    },
}

impl Broker {
    pub fn local_handoff(&self, session: &str) -> Result<Option<String>, BrokerError> {
        let (file, _) = self.profile_file()?;
        Ok(self.local_handoffs(&file)?.remove(session))
    }

    pub fn save_local_handoff(&self, session: &str, job: Option<&str>) -> Result<(), BrokerError> {
        let (mut file, _) = self.profile_file()?;
        let mut pending = self.local_handoffs(&file)?;
        match job {
            Some(job) => {
                if !pending.contains_key(session) && pending.len() >= 64 {
                    return Err(BrokerError::Agent("BG_QUEUE_FULL".into()));
                }
                pending.insert(session.to_owned(), job.to_owned());
            }
            None if pending.remove(session).is_none() => return Ok(()),
            None => {}
        }
        if pending.is_empty() {
            file.blobs.remove(PENDING);
        } else {
            let bytes = zeroize::Zeroizing::new(serde_json::to_vec(&pending)?);
            file.blobs
                .insert(PENDING.into(), self.vault.seal(PENDING, &bytes)?);
        }
        storage::set(STORAGE_KEY, &file.to_json()?)
    }

    fn local_handoffs(
        &self,
        file: &vault::VaultFile,
    ) -> Result<BTreeMap<String, String>, BrokerError> {
        match file.blobs.get(PENDING) {
            Some(blob) => Ok(serde_json::from_slice(&self.vault.open(PENDING, blob)?)?),
            None => Ok(BTreeMap::new()),
        }
    }
}

// ---- ticket signing + credential custodian bundle -------------------------
//
// The ticket MAC key lives only in a Vault blob. At unlock the app exports
// it once to the custodian, which stores a non-extractable verify-only
// CryptoKey; tickets are signed here (unlocked) and verified by the
// custodian. Provider credentials are provisioned to the custodian as a
// bundle keyed by providerRef {profileId, credentialEpoch}; tickets carry
// only the reference. credentialEpoch is a hash of the credential-bearing
// provider fields, so any provider/key change bumps it and old tickets
// fail explicitly (BG_PROVIDER_CHANGED) instead of being silently dropped.
pub(crate) const TICKET_BLOB: &str = "background_ticket_mac";

pub fn canonical_json(value: &serde_json::Value) -> String {
    match value {
        serde_json::Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let parts: Vec<String> = keys
                .iter()
                .map(|key| {
                    format!(
                        "{}:{}",
                        serde_json::to_string(key).unwrap(),
                        canonical_json(&map[*key])
                    )
                })
                .collect();
            format!("{{{}}}", parts.join(","))
        }
        serde_json::Value::Array(items) => format!(
            "[{}]",
            items.iter().map(canonical_json).collect::<Vec<_>>().join(",")
        ),
        other => serde_json::to_string(other).unwrap(),
    }
}

pub fn hmac_sha256(key: &[u8], message: &[u8]) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    let mut block = [0u8; 64];
    if key.len() > 64 {
        block[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        block[..key.len()].copy_from_slice(key);
    }
    let inner: Vec<u8> = block.iter().map(|b| b ^ 0x36).chain(message.iter().copied()).collect();
    let outer: Vec<u8> = block
        .iter()
        .map(|b| b ^ 0x5c)
        .chain(Sha256::digest(&inner).iter().copied())
        .collect();
    Sha256::digest(&outer).into()
}

impl Broker {
    fn ticket_state(&self) -> Result<(zeroize::Zeroizing<[u8; 32]>, u64), BrokerError> {
        let (mut file, _) = self.profile_file()?;
        if let Some(blob) = file.blobs.get(TICKET_BLOB) {
            let plain = self.vault.open(TICKET_BLOB, blob)?;
            let value: serde_json::Value = serde_json::from_slice(&plain)?;
            let hex = value["key"].as_str().ok_or(BrokerError::Corrupt("ticket key"))?;
            let mut key = zeroize::Zeroizing::new([0u8; 32]);
            for i in 0..32 {
                key[i] = u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16)
                    .map_err(|_| BrokerError::Corrupt("ticket key"))?;
            }
            return Ok((key, value["revokeEpoch"].as_u64().unwrap_or(0)));
        }
        let key = zeroize::Zeroizing::new(vault::random_bytes::<32>()?);
        let hex: String = key.iter().map(|b| format!("{b:02x}")).collect();
        let plain = zeroize::Zeroizing::new(
            serde_json::json!({"key": hex, "revokeEpoch": 0}).to_string(),
        );
        file.blobs.insert(
            TICKET_BLOB.into(),
            self.vault.seal(TICKET_BLOB, plain.as_bytes())?,
        );
        crate::storage::set(STORAGE_KEY, &file.to_json()?)?;
        Ok((key, 0))
    }

    /// Raw MAC key (base64) for one-time custodian provision at unlock.
    /// The custodian imports it verify-only and non-extractable.
    pub fn ticket_key_export(&self) -> Result<(String, u64), BrokerError> {
        use base64::Engine;
        let (key, epoch) = self.ticket_state()?;
        Ok((base64::engine::general_purpose::STANDARD.encode(&*key), epoch))
    }

    pub fn sign_ticket(&self, ticket: &serde_json::Value) -> Result<String, BrokerError> {
        use base64::Engine;
        let (key, _) = self.ticket_state()?;
        let mac = hmac_sha256(&*key, canonical_json(ticket).as_bytes());
        Ok(base64::engine::general_purpose::STANDARD.encode(mac))
    }

    pub fn revoke_epoch(&self) -> Result<u64, BrokerError> {
        Ok(self.ticket_state()?.1)
    }

    pub fn bump_revoke_epoch(&self) -> Result<u64, BrokerError> {
        let (key, epoch) = self.ticket_state()?;
        let next = epoch + 1;
        let (mut file, _) = self.profile_file()?;
        let hex: String = key.iter().map(|b| format!("{b:02x}")).collect();
        let plain = zeroize::Zeroizing::new(
            serde_json::json!({"key": hex, "revokeEpoch": next}).to_string(),
        );
        file.blobs.insert(
            TICKET_BLOB.into(),
            self.vault.seal(TICKET_BLOB, plain.as_bytes())?,
        );
        crate::storage::set(STORAGE_KEY, &file.to_json()?)?;
        Ok(next)
    }

    pub fn credential_epoch(config: &crate::ProviderConfig, secret: &str) -> String {
        use sha2::{Digest, Sha256};
        let material = format!(
            "{:?}|{}|{}|{}|{}",
            config.kind, config.base_url, config.extension_proxy, config.userscript_proxy, secret
        );
        let digest = Sha256::digest(material.as_bytes());
        digest[..8].iter().map(|b| format!("{b:02x}")).collect()
    }
}

#[cfg(test)]
mod ticket_tests {
    use super::*;

    #[test]
    fn canonical_json_sorts_keys_recursively() {
        let value = serde_json::json!({"b": {"d": 1, "c": [3, {"z": 1, "a": 2}]}, "a": "x"});
        assert_eq!(
            canonical_json(&value),
            r#"{"a":"x","b":{"c":[3,{"a":2,"z":1}],"d":1}}"#
        );
    }

    #[test]
    fn hmac_matches_rfc4231_vector() {
        // RFC 4231 test case 2
        let mac = hmac_sha256(b"Jefe", b"what do ya want for nothing?");
        let hex: String = mac.iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(
            hex,
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
    }
}

impl Broker {
    /// Rotated ChatGPT credential produced by a custodian executor run, to
    /// be re-sealed by the custodian. None when no refresh happened.
    pub fn take_credential_update(&self) -> Option<String> {
        self.credential_update.lock().unwrap().take()
    }

    pub(crate) fn record_credential_update(&self, credential: &str) {
        *self.credential_update.lock().unwrap() = Some(credential.to_owned());
    }

    /// Build the custodian credential bundle for a profile. This is the
    /// ONLY path by which a provider credential leaves the Vault for
    /// background work: it goes to the custodian (extension-sealed in
    /// tier A, memory-only in tier B/C), never into a job row.
    #[cfg(target_arch = "wasm32")]
    pub async fn background_credential_bundle(
        &self,
        id: Option<&str>,
    ) -> Result<serde_json::Value, BrokerError> {
        let (file, catalog) = self.profile_file()?;
        let id = id.filter(|id| !id.is_empty()).unwrap_or(&catalog.active);
        if !catalog.entries.iter().any(|entry| entry.id == id) {
            return Err(BrokerError::Agent("BG_PROVIDER_REQUIRED".into()));
        }
        let (mut config, key) = if id == catalog.active {
            (
                self.current_config(),
                self.vault.open(BLOB_API_KEY, &self.api_key_blob)?,
            )
        } else {
            let config_label = crate::profiles::config_key(id);
            let key_label = crate::profiles::secret_key(id);
            let config = self.vault.open(
                &config_label,
                file.blobs
                    .get(&config_label)
                    .ok_or(BrokerError::Corrupt("profile config"))?,
            )?;
            let key = self.vault.open(
                &key_label,
                file.blobs
                    .get(&key_label)
                    .ok_or(BrokerError::Corrupt("profile key"))?,
            )?;
            (serde_json::from_slice(&config)?, key)
        };
        Self::validate_background_provider(&config)?;
        let key = std::str::from_utf8(&key)
            .map_err(|_| BrokerError::Corrupt("provider credential"))?;
        let secret = config.requires_auth && !key.is_empty()
            || config.kind == crate::ProviderKind::ChatGptPlan;
        let epoch = Self::credential_epoch(&config, key);
        let provider = if config.kind == crate::ProviderKind::ChatGptPlan {
            let (path, label) = Self::plan_location(id, "credential");
            let label = format!("blob:{label}");
            let ciphertext = crate::opfs::get(&path)
                .await?
                .ok_or_else(|| BrokerError::Agent("BG_LOGIN_REQUIRED".into()))?;
            let name = label.strip_prefix("blob:").unwrap();
            let plaintext = zeroize::Zeroizing::new(self.open_blob(name, &ciphertext)?);
            let credential: serde_json::Value = serde_json::from_slice(&plaintext)?;
            if credential["auth_kind"] == "device" && !config.userscript_proxy {
                config.extension_proxy = true;
            }
            let capability = PlanCapability::Custodian {
                credential: zeroize::Zeroizing::new(credential.to_string()),
                path,
                label,
            };
            serde_json::to_string(&(config.clone(), key, capability))?
        } else {
            serde_json::to_string(&(config.clone(), key))?
        };
        Ok(serde_json::json!({
            "providerRef": {"profileId": id, "credentialEpoch": epoch},
            "provider": provider,
            "secret": secret,
            "kind": format!("{:?}", config.kind),
            "extensionProxy": config.extension_proxy,
            "userscriptProxy": config.userscript_proxy,
            "extensionId": config.extension_id,
        }))
    }
}

impl Broker {
    pub fn new_ticket_id() -> Result<String, BrokerError> {
        let bytes = vault::random_bytes::<16>()?;
        let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        Ok(format!(
            "{}-{}-{}-{}-{}",
            &hex[0..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..32]
        ))
    }
}
