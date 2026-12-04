//! Slot management always operates on the latest ciphertext file and keeps the same DEK.
use crate::{Broker, BrokerError, STORAGE_KEY, load_file, storage};
use serde::{Deserialize, Serialize};
use vault::{Slot, SlotKind, VaultFile};
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct UiPreferences {
    #[serde(default)]
    pub locale: ui_i18n::Locale,
    pub light: bool,
    pub idle_minutes: u32,
}
impl Default for UiPreferences {
    fn default() -> Self {
        Self {
            locale: Default::default(),
            light: false,
            idle_minutes: 15,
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
    fn old_preferences_default_to_traditional_chinese_and_locale_round_trips() {
        let mut prefs: UiPreferences =
            serde_json::from_str(r#"{"light":true,"idle_minutes":30}"#).unwrap();
        assert_eq!(prefs.locale, ui_i18n::Locale::TraditionalChinese);
        prefs.locale = ui_i18n::Locale::English;
        let restored: UiPreferences =
            serde_json::from_str(&serde_json::to_string(&prefs).unwrap()).unwrap();
        assert_eq!(restored.locale, ui_i18n::Locale::English);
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
