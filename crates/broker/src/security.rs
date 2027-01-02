//! Slot management always operates on the latest ciphertext file and keeps the same DEK.
use crate::{Broker, BrokerError, STORAGE_KEY, load_file, storage};
use serde::{Deserialize, Serialize};
use vault::{RecoveryKey, Slot, SlotKind, Vault, VaultFile};
#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DebugLevel {
    Trace,
    Debug,
    #[default]
    Info,
    Warn,
    Error,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct UiPreferences {
    #[serde(default = "default_ui_locale")]
    pub locale: ui_i18n::Locale,
    pub light: bool,
    pub idle_minutes: u32,
    #[serde(default)]
    pub debug_enabled: bool,
    #[serde(default)]
    pub debug_level: DebugLevel,
}
// Called only when a preference has no saved locale (new or legacy vault).
// Existing locale values, including legacy zh-TW, are deserialized unchanged.
fn default_ui_locale() -> ui_i18n::Locale {
    #[cfg(target_family = "wasm")]
    let language = web_sys::window().and_then(|w| w.navigator().language());
    #[cfg(not(target_family = "wasm"))]
    let language: Option<String> = None;
    ui_i18n::Locale::from_browser_language(language.as_deref())
}
impl Default for UiPreferences {
    fn default() -> Self {
        Self {
            locale: default_ui_locale(),
            light: false,
            idle_minutes: 15,
            debug_enabled: false,
            debug_level: DebugLevel::default(),
        }
    }
}
fn remove_slot(file: &mut VaultFile, index: usize) -> Result<(), BrokerError> {
    if file
        .slots
        .get(index)
        .is_none_or(|s| s.kind != SlotKind::Passkey)
    {
        return Err(BrokerError::Corrupt("passkey slot missing"));
    }
    if file.slots.len() <= 1 {
        return Err(BrokerError::Corrupt("cannot remove last unlock method"));
    }
    file.slots.remove(index);
    Ok(())
}
fn replace_recovery(file: &mut VaultFile, slot: Slot) {
    file.slots.retain(|s| s.kind != SlotKind::Recovery);
    file.slots.push(slot);
}

/// Outcome of rebinding an imported backup vault to this device.
pub struct BackupRebind {
    pub vault_json: String,
    /// Fresh recovery key to show once; set when replacing the unlock slots.
    pub recovery: Option<zeroize::Zeroizing<String>>,
    pub passkey_bound: bool,
    /// No backup slot (old backup, or settings were not included): the
    /// vault is imported unchanged and needs its original unlock method.
    pub legacy: bool,
}

/// Pure core of backup rebinding, split from the WebAuthn ceremony so it
/// is testable with fake PRF outputs. The backup code is verified by
/// AEAD-unwrapping the DEK from the backup slot, never by string
/// comparison. With a new passkey PRF, the imported copy is decoupled
/// from the old device: old passkey slots and every recovery slot
/// (including the one-time backup slot) are replaced by the new passkey
/// slot plus a fresh recovery slot. Explicit key-only import replaces every
/// slot with a fresh recovery slot. A failed ceremony never calls this path.
pub fn rebind_backup_vault_with(
    mut file: VaultFile,
    backup_code: &str,
    passkey: Option<(Vec<u8>, [u8; 32])>,
) -> Result<BackupRebind, BrokerError> {
    let Some(slot) = file.backup_slot().cloned() else {
        return Ok(BackupRebind {
            vault_json: file.to_json()?,
            recovery: None,
            passkey_bound: false,
            legacy: true,
        });
    };
    let key = RecoveryKey::parse(backup_code)?;
    let vault = Vault::unlock_recovery(&slot, &key)?;
    // The DEK must actually read this vault's blobs, not just unwrap.
    Broker::from_unlocked(
        Vault::unlock_recovery(&slot, &key)?,
        &file,
    )?;
    let (recovery_slot, recovery_key) = vault.add_recovery_slot()?;
    let passkey_bound = passkey.is_some();
    file.slots = match passkey {
        Some((id, prf)) => vec![vault.add_passkey_slot(&id, &prf)?, recovery_slot],
        None => {
            file.prf_salt = vault::B64(vault::random_bytes::<32>()?.to_vec());
            vec![recovery_slot]
        }
    };
    Ok(BackupRebind {
        vault_json: file.to_json()?,
        recovery: Some(recovery_key.to_display()),
        passkey_bound,
        legacy: false,
    })
}

/// Verify the backup code against the payload vault, then enroll this
/// device's passkey and rebind. Enrollment failure (no authenticator, PRF
/// unsupported, user dismissed) aborts the import: the error propagates
/// and nothing is written, so an imported copy is never silently left
/// coupled to the original device. A wrong backup code errors before any
/// passkey prompt.
pub async fn rebind_backup_vault(
    vault_json: &str,
    backup_code: &str,
    key_only: bool,
) -> Result<BackupRebind, BrokerError> {
    let file = VaultFile::from_json(vault_json)?;
    if key_only || file.backup_slot().is_none() {
        return rebind_backup_vault_with(file, backup_code, None);
    }
    // Verify first so a wrong code never triggers a passkey ceremony.
    let slot = file.backup_slot().expect("checked above").clone();
    let key = RecoveryKey::parse(backup_code)?;
    Vault::unlock_recovery(&slot, &key)?;
    let (id, prf) = crate::enroll_passkey(&file.prf_salt_bytes()).await?;
    rebind_backup_vault_with(file, backup_code, Some((id, *prf)))
}
/// Replace every unlock slot with the new passkey plus a fresh recovery
/// slot. Pure core of settings decoupling, testable with a fake PRF.
fn decouple_slots(
    file: &mut VaultFile,
    vault: &Vault,
    cred_id: &[u8],
    prf: &[u8; 32],
) -> Result<zeroize::Zeroizing<String>, BrokerError> {
    let passkey_slot = vault.add_passkey_slot(cred_id, prf)?;
    let (recovery_slot, recovery_key) = vault.add_recovery_slot()?;
    file.slots = vec![passkey_slot, recovery_slot];
    Ok(recovery_key.to_display())
}
impl Broker {
    pub fn passkey_slots(&self) -> Result<Vec<(String, String)>, BrokerError> {
        let (file, _) = self.profile_file()?;
        Ok(file
            .slots
            .iter()
            .filter(|s| s.kind == SlotKind::Passkey)
            .map(|s| {
                (
                    s.cred_id.0.iter().map(|b| format!("{b:02x}")).collect(),
                    s.cred_id
                        .0
                        .iter()
                        .take(6)
                        .map(|b| format!("{b:02x}"))
                        .collect(),
                )
            })
            .collect())
    }
    /// True when this vault still carries the one-time backup slot, i.e.
    /// it was imported without decoupling (older import path) and the
    /// backup code plus the original device's credentials still unlock it.
    pub fn backup_decoupling_pending(&self) -> Result<bool, BrokerError> {
        let (file, _) = self.profile_file()?;
        Ok(file.backup_slot().is_some())
    }
    /// One-click decoupling for an already-imported copy that still has
    /// its backup slot: enroll this device's passkey, then replace every
    /// slot (original passkeys, old recovery, backup slot) with the new
    /// passkey plus a fresh recovery key, so the backup code stops
    /// unlocking this copy. Enrollment happens before any write, so a
    /// failed or dismissed ceremony leaves storage untouched. Returns
    /// the fresh recovery key to show once.
    pub async fn decouple_backup(&self) -> Result<zeroize::Zeroizing<String>, BrokerError> {
        let file = load_file()?;
        if file.backup_slot().is_none() {
            return Err(BrokerError::Corrupt("no backup slot to decouple"));
        }
        let (id, prf) = crate::enroll_passkey(&file.prf_salt_bytes()).await?;
        let (mut latest, _) = self.profile_file()?;
        if latest.prf_salt.0 != file.prf_salt.0 || latest.backup_slot().is_none() {
            return Err(BrokerError::Corrupt("vault changed during enrollment"));
        }
        let recovery = decouple_slots(&mut latest, &self.vault, &id, &prf)?;
        storage::set(STORAGE_KEY, &latest.to_json()?)?;
        Ok(recovery)
    }
    pub async fn add_passkey(&self) -> Result<(), BrokerError> {
        let file = load_file()?;
        let (id, prf) = crate::enroll_passkey(&file.prf_salt_bytes()).await?;
        let (mut latest, _) = self.profile_file()?;
        if latest.prf_salt.0 != file.prf_salt.0 {
            return Err(BrokerError::Corrupt("vault changed during enrollment"));
        }
        if latest.passkey_slot(&id).is_none() {
            latest.slots.push(self.vault.add_passkey_slot(&id, &prf)?);
        }
        storage::set(STORAGE_KEY, &latest.to_json()?)
    }
    pub fn remove_passkey(&self, credential: &str) -> Result<(), BrokerError> {
        let (mut file, _) = self.profile_file()?;
        let index = file
            .slots
            .iter()
            .position(|s| {
                s.kind == SlotKind::Passkey
                    && s.cred_id
                        .0
                        .iter()
                        .map(|b| format!("{b:02x}"))
                        .collect::<String>()
                        == credential
            })
            .ok_or(BrokerError::UnknownCredential)?;
        remove_slot(&mut file, index)?;
        storage::set(STORAGE_KEY, &file.to_json()?)
    }
    pub fn regenerate_recovery(&self) -> Result<zeroize::Zeroizing<String>, BrokerError> {
        let (mut file, _) = self.profile_file()?;
        let (slot, key) = self.vault.add_recovery_slot()?;
        replace_recovery(&mut file, slot);
        storage::set(STORAGE_KEY, &file.to_json()?)?;
        Ok(key.to_display())
    }
    pub fn ui_preferences(&self) -> Result<UiPreferences, BrokerError> {
        let (file, _) = self.profile_file()?;
        file.blobs
            .get("ui_preferences")
            .map(|s| {
                Ok(serde_json::from_slice(
                    &self.vault.open("ui_preferences", s)?,
                )?)
            })
            .unwrap_or_else(|| Ok(UiPreferences::default()))
    }
    pub fn save_ui_preferences(&self, prefs: &UiPreferences) -> Result<(), BrokerError> {
        let (mut file, _) = self.profile_file()?;
        file.blobs.insert(
            "ui_preferences".into(),
            self.vault
                .seal("ui_preferences", &serde_json::to_vec(prefs)?)?,
        );
        storage::set(STORAGE_KEY, &file.to_json()?)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use vault::{RecoveryKey, Vault};
    #[test]
    fn missing_locale_uses_browser_default_and_saved_locale_round_trips() {
        let mut prefs: UiPreferences =
            serde_json::from_str(r#"{"light":true,"idle_minutes":30}"#).unwrap();
        assert_eq!(prefs.locale, ui_i18n::Locale::English);
        prefs.locale = ui_i18n::Locale::TraditionalChinese;
        let restored: UiPreferences =
            serde_json::from_str(&serde_json::to_string(&prefs).unwrap()).unwrap();
        assert_eq!(restored.locale, ui_i18n::Locale::TraditionalChinese);
        assert!(restored.light);
        assert_eq!(restored.idle_minutes, 30);
    }
    #[test]
    fn rotation_keeps_data_and_replaces_old_recovery() {
        let vault = Vault::generate().unwrap();
        let mut f = VaultFile::new([1; 32]);
        let (old, key) = vault.add_recovery_slot().unwrap();
        f.slots.push(old.clone());
        let data = vault.seal("x", b"data").unwrap();
        let (new, new_key) = vault.add_recovery_slot().unwrap();
        replace_recovery(&mut f, new);
        assert_eq!(f.slots.len(), 1);
        assert!(Vault::unlock_recovery(f.recovery_slot().unwrap(), &key).is_err());
        let unlocked = Vault::unlock_recovery(
            f.recovery_slot().unwrap(),
            &RecoveryKey::parse(&new_key.to_display()).unwrap(),
        )
        .unwrap();
        assert_eq!(&unlocked.open("x", &data).unwrap()[..], b"data");
    }
    #[test]
    fn backup_code_rebinds_to_new_passkey_and_decouples_old_device() {
        // Device A vault: passkey A + recovery A, plus the one-time backup
        // slot under the backup code, as prepare_backup_vault produces.
        let vault = Vault::generate().unwrap();
        let mut f = VaultFile::new([7; 32]);
        let prf_a = [1; 32];
        f.slots.push(vault.add_passkey_slot(b"cred-a", &prf_a).unwrap());
        let (recovery_a, key_a) = vault.add_recovery_slot().unwrap();
        f.slots.push(recovery_a);
        let backup_key = RecoveryKey::generate().unwrap();
        f.slots
            .push(vault.add_recovery_slot_with_key(&backup_key, b"backup").unwrap());
        // Blobs Broker::from_unlocked requires; seal placeholders with the DEK.
        let config = serde_json::json!({
            "kind": "openai", "model": "auto", "base_url": "https://api.openai.com/v1", "requires_auth": false
        });
        f.blobs.insert(
            "provider_config".into(),
            vault.seal("provider_config", config.to_string().as_bytes()).unwrap(),
        );
        f.blobs.insert(
            "api_key".into(),
            vault.seal("api_key", b"secret-a").unwrap(),
        );
        let code = backup_key.to_display();

        // Wrong backup code is rejected cryptographically, before binding.
        let wrong = RecoveryKey::generate().unwrap().to_display();
        assert!(rebind_backup_vault_with(f.clone(), &wrong, Some((b"cred-b".to_vec(), [2; 32]))).is_err());

        // Device B binds its passkey with only the backup code.
        let prf_b = [2; 32];
        let out = rebind_backup_vault_with(f.clone(), &code, Some((b"cred-b".to_vec(), prf_b))).unwrap();
        assert!(out.passkey_bound && !out.legacy);
        let bound = VaultFile::from_json(&out.vault_json).unwrap();
        assert_eq!(bound.slots.len(), 2);
        assert!(bound.backup_slot().is_none());
        // B passkey unlocks and reads A's data.
        let unlocked = Vault::unlock_passkey(bound.passkey_slot(b"cred-b").unwrap(), &prf_b).unwrap();
        assert_eq!(&*unlocked.open("api_key", &bound.blobs["api_key"]).unwrap(), b"secret-a");
        // Decoupled: A passkey, A recovery, and the backup code no longer unlock.
        assert!(bound.passkey_slot(b"cred-a").is_none());
        for slot in bound.recovery_slots() {
            assert!(Vault::unlock_recovery(slot, &key_a).is_err());
            assert!(Vault::unlock_recovery(slot, &backup_key).is_err());
        }
        // Fresh recovery key does unlock.
        let fresh = RecoveryKey::parse(out.recovery.as_deref().unwrap()).unwrap();
        assert!(Vault::unlock_recovery(bound.recovery_slot().unwrap(), &fresh).is_ok());

        // Explicit key-only import never keeps the original unlock slots.
        let only = rebind_backup_vault_with(f.clone(), &code, None).unwrap();
        assert!(!only.passkey_bound && !only.legacy);
        let copy = VaultFile::from_json(&only.vault_json).unwrap();
        assert!(copy.backup_slot().is_none());
        assert_eq!(copy.slots.len(), 1);
        let slot = copy.recovery_slot().unwrap();
        assert!(Vault::unlock_recovery(slot, &backup_key).is_err());
        let key = RecoveryKey::parse(only.recovery.as_deref().unwrap()).unwrap();
        assert!(Vault::unlock_recovery(slot, &key).is_ok());

        // Legacy vault without a backup slot imports unchanged.
        let mut legacy = f.clone();
        legacy.slots.retain(|s| s.cred_id.0 != b"backup");
        let out = rebind_backup_vault_with(legacy, &code, Some((b"cred-b".to_vec(), prf_b))).unwrap();
        assert!(out.legacy && !out.passkey_bound);
    }

    #[test]
    fn settings_decoupling_replaces_every_old_slot() {
        // Imported-but-coupled copy: original passkey + recovery + backup slot.
        let vault = Vault::generate().unwrap();
        let mut f = VaultFile::new([9; 32]);
        f.slots.push(vault.add_passkey_slot(b"cred-a", &[1; 32]).unwrap());
        let (recovery_a, key_a) = vault.add_recovery_slot().unwrap();
        f.slots.push(recovery_a);
        let backup_key = RecoveryKey::generate().unwrap();
        f.slots
            .push(vault.add_recovery_slot_with_key(&backup_key, b"backup").unwrap());
        let data = vault.seal("x", b"data").unwrap();

        let fresh = decouple_slots(&mut f, &vault, b"cred-b", &[2; 32]).unwrap();
        assert_eq!(f.slots.len(), 2);
        assert!(f.backup_slot().is_none());
        assert!(f.passkey_slot(b"cred-a").is_none());
        let unlocked = Vault::unlock_passkey(f.passkey_slot(b"cred-b").unwrap(), &[2; 32]).unwrap();
        assert_eq!(&unlocked.open("x", &data).unwrap()[..], b"data");
        // Backup code and old recovery no longer unlock; fresh recovery does.
        for slot in f.recovery_slots() {
            assert!(Vault::unlock_recovery(slot, &backup_key).is_err());
            assert!(Vault::unlock_recovery(slot, &key_a).is_err());
        }
        let fresh_key = RecoveryKey::parse(&fresh).unwrap();
        assert!(Vault::unlock_recovery(f.recovery_slot().unwrap(), &fresh_key).is_ok());
    }

    #[test]
    fn removal_never_erases_last_unlock_method() {
        let v = Vault::generate().unwrap();
        let mut f = VaultFile::new([2; 32]);
        f.slots.push(v.add_passkey_slot(b"a", &[3; 32]).unwrap());
        assert!(remove_slot(&mut f, 0).is_err());
        let (slot, _) = v.add_recovery_slot().unwrap();
        f.slots.push(slot);
        assert!(remove_slot(&mut f, 1).is_err());
        remove_slot(&mut f, 0).unwrap();
        assert_eq!(f.slots.len(), 1);
        assert!(f.recovery_slot().is_some());
    }
}
/// Wall clock for idle locking; do not use Rust Instant on wasm32-unknown-unknown.
pub fn now_ms() -> u64 {
    #[cfg(target_family = "wasm")]
    {
        js_sys::Date::now() as u64
    }
    #[cfg(not(target_family = "wasm"))]
    {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64
    }
}

/// The HTML language tag describes the canvas UI to the browser and assistive technology.
pub fn set_document_locale(locale: ui_i18n::Locale) {
    #[cfg(target_family = "wasm")]
    if let Some(root) = web_sys::window()
        .and_then(|w| w.document())
        .and_then(|d| d.document_element())
    {
        if root.get_attribute("lang").as_deref() != Some(locale.code()) {
            let _ = root.set_attribute("lang", locale.code());
        }
    }
    #[cfg(not(target_family = "wasm"))]
    let _ = locale;
}
