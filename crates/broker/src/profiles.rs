//! Single-file, encrypted provider catalog. Mutation is staged on a VaultFile clone and the
//! caller commits the whole vault atomically. Legacy aliases mirror the active profile.
use crate::{BLOB_API_KEY, BLOB_CONFIG, BrokerError, ProviderConfig};
use serde::{Deserialize, Serialize};
use vault::{Vault, VaultFile};
const INDEX: &str = "provider/index";

#[derive(Clone, Serialize, Deserialize)]
pub struct Profile {
    pub id: String,
    pub name: String,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Profiles {
    pub active: String,
    pub default: String,
    pub entries: Vec<Profile>,
}
pub(crate) fn config_key(id: &str) -> String {
    format!("provider/{id}/config")
}
pub(crate) fn secret_key(id: &str) -> String {
    format!("provider/{id}/key")
}

pub fn load(vault: &Vault, file: &VaultFile) -> Result<Profiles, BrokerError> {
    let Some(blob) = file.blobs.get(INDEX) else {
        if file.blobs.keys().any(|key| key.starts_with("provider/")) {
            return Err(BrokerError::Corrupt("provider index missing"));
        }
        // Verify BOTH old blobs before preparing a migration.
        let cfg = file
            .blobs
            .get(BLOB_CONFIG)
            .ok_or(BrokerError::Corrupt("legacy provider config"))?;
        let cfg: ProviderConfig = serde_json::from_slice(&vault.open(BLOB_CONFIG, cfg)?)?;
        cfg.validate()?;
        let secret = vault.open(
            BLOB_API_KEY,
            file.blobs
                .get(BLOB_API_KEY)
                .ok_or(BrokerError::Corrupt("legacy provider key"))?,
        )?;
        cfg.validate_secret(
            std::str::from_utf8(&secret)
                .map_err(|_| BrokerError::Corrupt("legacy key encoding"))?,
        )?;
        return Ok(Profiles {
            active: "default".into(),
            default: "default".into(),
            entries: vec![Profile {
                id: "default".into(),
                name: "原有設定".into(),
            }],
        });
    };
    let profiles: Profiles = serde_json::from_slice(&vault.open(INDEX, blob)?)?;
    let mut ids = std::collections::HashSet::new();
    for entry in &profiles.entries {
        if entry.id.is_empty()
            || !entry
                .id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
            || !ids.insert(&entry.id)
        {
            return Err(BrokerError::Corrupt("provider profile id"));
        }
        let cfg: ProviderConfig = serde_json::from_slice(
            &vault.open(
                &config_key(&entry.id),
                file.blobs
                    .get(&config_key(&entry.id))
                    .ok_or(BrokerError::Corrupt("profile config"))?,
            )?,
        )?;
        cfg.validate()?;
        let key = vault.open(
            &secret_key(&entry.id),
            file.blobs
                .get(&secret_key(&entry.id))
                .ok_or(BrokerError::Corrupt("profile key"))?,
        )?;
        cfg.validate_secret(
            std::str::from_utf8(&key).map_err(|_| BrokerError::Corrupt("profile key encoding"))?,
        )?;
    }
    if !ids.contains(&profiles.active) || !ids.contains(&profiles.default) {
        return Err(BrokerError::Corrupt("profile active/default missing"));
    }
    for (profile_key, alias) in [
        (config_key(&profiles.active), BLOB_CONFIG),
        (secret_key(&profiles.active), BLOB_API_KEY),
    ] {
        let indexed = vault.open(
            &profile_key,
            file.blobs
                .get(&profile_key)
                .ok_or(BrokerError::Corrupt("active profile missing"))?,
        )?;
        let mirrored = vault.open(
            alias,
            file.blobs
                .get(alias)
                .ok_or(BrokerError::Corrupt("legacy alias missing"))?,
        )?;
        if indexed != mirrored {
            return Err(BrokerError::Corrupt(
                "active profile differs from legacy alias; older app may have written this vault",
            ));
        }
    }
    Ok(profiles)
}

pub fn migrate(vault: &Vault, file: &mut VaultFile) -> Result<Profiles, BrokerError> {
    let profiles = load(vault, file)?;
    if !file.blobs.contains_key(INDEX) {
        let cfg = vault.open(BLOB_CONFIG, &file.blobs[BLOB_CONFIG])?;
        let secret = vault.open(BLOB_API_KEY, &file.blobs[BLOB_API_KEY])?;
        file.blobs.insert(
            config_key("default"),
            vault.seal(&config_key("default"), &cfg)?,
        );
        file.blobs.insert(
            secret_key("default"),
            vault.seal(&secret_key("default"), &secret)?,
        );
        save(vault, file, &profiles)?;
    }
    Ok(profiles)
}

pub fn save(vault: &Vault, file: &mut VaultFile, profiles: &Profiles) -> Result<(), BrokerError> {
    file.blobs.insert(
        INDEX.into(),
        vault.seal(INDEX, &serde_json::to_vec(profiles)?)?,
    );
    let id = &profiles.active;
    let cfg = vault.open(
        &config_key(id),
        file.blobs
            .get(&config_key(id))
            .ok_or(BrokerError::Corrupt("active profile config"))?,
    )?;
    let key = vault.open(
        &secret_key(id),
        file.blobs
            .get(&secret_key(id))
            .ok_or(BrokerError::Corrupt("active profile key"))?,
    )?;
    file.blobs
        .insert(BLOB_CONFIG.into(), vault.seal(BLOB_CONFIG, &cfg)?);
    file.blobs
        .insert(BLOB_API_KEY.into(), vault.seal(BLOB_API_KEY, &key)?);
    Ok(())
}

pub fn put(
    vault: &Vault,
    file: &mut VaultFile,
    profiles: &mut Profiles,
    id: &str,
    name: &str,
    cfg: &ProviderConfig,
    secret: &str,
) -> Result<(), BrokerError> {
    cfg.validate()?;
    cfg.validate_secret(secret)?;
    if name.trim().is_empty() {
        return Err(BrokerError::Corrupt("profile name is empty"));
    }
    let entry = profiles
        .entries
        .iter_mut()
        .find(|p| p.id == id)
        .ok_or(BrokerError::Corrupt("unknown profile"))?;
    entry.name = name.trim().chars().take(80).collect();
    file.blobs.insert(
        config_key(id),
        vault.seal(&config_key(id), &serde_json::to_vec(cfg)?)?,
    );
    file.blobs.insert(
        secret_key(id),
        vault.seal(&secret_key(id), secret.as_bytes())?,
    );
    save(vault, file, profiles)
}

pub fn remove(
    vault: &Vault,
    file: &mut VaultFile,
    profiles: &mut Profiles,
    id: &str,
) -> Result<(), BrokerError> {
    if profiles.entries.len() <= 1 || !profiles.entries.iter().any(|p| p.id == id) {
        return Err(BrokerError::Corrupt("cannot remove last/unknown profile"));
    }
    profiles.entries.retain(|p| p.id != id);
    if profiles.default == id {
        profiles.default = profiles.entries[0].id.clone();
    }
    if profiles.active == id {
        profiles.active = profiles.default.clone();
    }
    file.blobs.remove(&config_key(id));
    file.blobs.remove(&secret_key(id));
    save(vault, file, profiles)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{ProviderKind, provision::provision_recovery_only};
    #[test]
    fn legacy_migration_is_idempotent_and_profiles_never_mix_keys() {
        let cfg = ProviderConfig::new(ProviderKind::OpenAi, "legacy-model");
        let p = provision_recovery_only(&cfg, "LEGACY-SECRET", [7; 32]).unwrap();
        let (vault, mut file) = (p.vault, p.file);
        let mut profiles = migrate(&vault, &mut file).unwrap();
        let before = file.to_json().unwrap();
        migrate(&vault, &mut file).unwrap();
        assert_eq!(file.to_json().unwrap(), before);
        profiles.entries.push(Profile {
            id: "second".into(),
            name: "PRIVATE-NAME".into(),
        });
        profiles.active = "second".into();
        let cfg = ProviderConfig::new(ProviderKind::Anthropic, "second-model");
        put(
            &vault,
            &mut file,
            &mut profiles,
            "second",
            "PRIVATE-NAME",
            &cfg,
            "SECOND-SECRET",
        )
        .unwrap();
        assert_eq!(
            &*vault.open(BLOB_API_KEY, &file.blobs[BLOB_API_KEY]).unwrap(),
            b"SECOND-SECRET"
        );
        profiles.active = "default".into();
        save(&vault, &mut file, &profiles).unwrap();
        assert_eq!(
            &*vault.open(BLOB_API_KEY, &file.blobs[BLOB_API_KEY]).unwrap(),
            b"LEGACY-SECRET"
        );
        let disk = file.to_json().unwrap();
        for secret in [
            "PRIVATE-NAME",
            "second-model",
            "LEGACY-SECRET",
            "SECOND-SECRET",
        ] {
            assert!(!disk.contains(secret));
        }
        assert_eq!(load(&vault, &file).unwrap().entries.len(), 2);
        assert!(
            vault
                .open(&secret_key("default"), &file.blobs[&secret_key("second")])
                .is_err()
        );
        remove(&vault, &mut file, &mut profiles, "default").unwrap();
        assert_eq!(profiles.active, "second");
        assert_eq!(profiles.default, "second");
        assert!(!file.blobs.contains_key(&secret_key("default")));
        assert!(remove(&vault, &mut file, &mut profiles, "second").is_err());
    }
    #[test]
    fn corrupt_index_or_credential_blocks_migration_without_replacing_any_blob() {
        let cfg = ProviderConfig::new(ProviderKind::OpenAi, "m");
        let p = provision_recovery_only(&cfg, "secret", [7; 32]).unwrap();
        let (vault, mut file) = (p.vault, p.file);
        migrate(&vault, &mut file).unwrap();
        file.blobs.insert(
            secret_key("default"),
            vault.seal("wrong-label", b"secret").unwrap(),
        );
        let before = file.to_json().unwrap();
        assert!(migrate(&vault, &mut file).is_err());
        assert_eq!(file.to_json().unwrap(), before);
        file.blobs
            .insert(INDEX.into(), vault.seal(INDEX, b"not JSON").unwrap());
        assert!(load(&vault, &file).is_err());
    }
    #[test]
    fn oauth_paths_and_aad_are_separate_for_every_profile_and_legacy_paths_are_preserved() {
        let old = crate::Broker::plan_location("default", "credential");
        assert_eq!(old.0, "wasm-agent/providers/chatgpt-plan/credential.enc");
        let a = crate::Broker::plan_location("a", "credential");
        let b = crate::Broker::plan_location("b", "credential");
        assert_ne!(a, b);
        assert_ne!(a, old);
    }

    #[test]
    fn missing_index_and_legacy_only_updates_do_not_silently_replace_profiles() {
        let cfg = ProviderConfig::new(ProviderKind::OpenAi, "m");
        let p = provision_recovery_only(&cfg, "secret", [7; 32]).unwrap();
        let (vault, mut file) = (p.vault, p.file);
        migrate(&vault, &mut file).unwrap();
        let saved = file.blobs.remove(INDEX).unwrap();
        let before = file.to_json().unwrap();
        assert!(migrate(&vault, &mut file).is_err());
        assert_eq!(file.to_json().unwrap(), before);
        file.blobs.insert(INDEX.into(), saved);
        file.blobs.insert(
            BLOB_API_KEY.into(),
            vault.seal(BLOB_API_KEY, b"changed-by-old-app").unwrap(),
        );
        assert!(load(&vault, &file).is_err());
    }
}
