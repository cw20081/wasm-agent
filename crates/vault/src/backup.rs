//! Authenticated, independently keyed backup envelope. This module does no I/O.
//!
//! The recovery key belongs to this envelope, not the application's vault.
//! Callers must construct the payload from the user's selected categories before
//! sealing it; an envelope must never contain unselected vault blobs.
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::{RecoveryKey, Sealed, Slot, SlotKind, Vault, VaultError};

const LABEL: &str = "backup/envelope/v1";
const FORMAT: &str = "wasm-agent-backup";

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Envelope {
    format: String,
    version: u8,
    slot: Slot,
    payload: Sealed,
}

/// Encrypt a complete payload with a new, random recovery key.
pub fn seal(payload: &[u8]) -> Result<(String, Zeroizing<String>), VaultError> {
    let key = RecoveryKey::generate()?;
    Ok((seal_with_key(payload, &key)?, key.to_display()))
}

/// Encrypt a complete payload under a caller-supplied recovery key, so the
/// same code can also unwrap the payload vault's backup slot on import.
pub fn seal_with_key(payload: &[u8], key: &RecoveryKey) -> Result<String, VaultError> {
    let vault = Vault::generate()?;
    let slot = vault.add_recovery_slot_with_key(key, &[])?;
    let payload = vault.seal(LABEL, payload)?;
    let envelope = Envelope {
        format: FORMAT.into(),
        version: 1,
        slot,
        payload,
    };
    Ok(serde_json::to_string(&envelope)?)
}

/// Verify and decrypt the entire envelope before any restore writes occur.
pub fn open(envelope: &str, recovery: &str) -> Result<Zeroizing<Vec<u8>>, VaultError> {
    let envelope: Envelope = serde_json::from_str(envelope)?;
    if envelope.format != FORMAT
        || envelope.version != 1
        || envelope.slot.kind != SlotKind::Recovery
    {
        return Err(VaultError::Format("unsupported backup envelope"));
    }
    let key = RecoveryKey::parse(recovery)?;
    let vault = Vault::unlock_recovery(&envelope.slot, &key)?;
    vault.open(LABEL, &envelope.payload)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encrypted_roundtrip_and_wrong_key() {
        let secret = b"provider secret and private workspace contents";
        let (archive, key) = seal(secret).unwrap();
        assert!(!archive.contains("provider secret"));
        assert_eq!(&*open(&archive, &key).unwrap(), secret);
        let (_, other_key) = seal(b"other").unwrap();
        assert!(open(&archive, &other_key).is_err());
    }

    #[test]
    fn seal_with_caller_key_only_opens_with_that_key() {
        let key = RecoveryKey::generate().unwrap();
        let archive = seal_with_key(b"payload", &key).unwrap();
        assert_eq!(&*open(&archive, &key.to_display()).unwrap(), b"payload");
        let other = RecoveryKey::generate().unwrap();
        assert!(open(&archive, &other.to_display()).is_err());
    }

    #[test]
    fn tampering_and_unknown_format_are_rejected() {
        let (archive, key) = seal(b"sensitive").unwrap();
        let mut value: serde_json::Value = serde_json::from_str(&archive).unwrap();
        value["payload"]["ct"] = serde_json::json!("AAAA");
        assert!(open(&value.to_string(), &key).is_err());
        let mut value: serde_json::Value = serde_json::from_str(&archive).unwrap();
        value["version"] = serde_json::json!(2);
        assert!(open(&value.to_string(), &key).is_err());
    }
}
