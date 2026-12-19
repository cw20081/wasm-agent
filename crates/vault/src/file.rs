//! Serializable on-disk format.
//!
//! Everything in this module is **ciphertext or public data**. It is safe to
//! put in localStorage / IndexedDB / OPFS and safe to upload to a cloud drive:
//! without a passkey (PRF output) or the recovery key nobody can unwrap the DEK.

use std::collections::BTreeMap;
use std::fmt;

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Deserialize, Deserializer, Serialize, Serializer};

use crate::VaultError;

/// Bytes serialized as unpadded base64url.
#[derive(Clone, PartialEq, Eq, Default)]
pub struct B64(pub Vec<u8>);

impl fmt::Debug for B64 {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "B64({} bytes)", self.0.len())
    }
}

impl Serialize for B64 {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&URL_SAFE_NO_PAD.encode(&self.0))
    }
}

impl<'de> Deserialize<'de> for B64 {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let s = String::deserialize(d)?;
        URL_SAFE_NO_PAD
            .decode(s.as_bytes())
            .map(B64)
            .map_err(serde::de::Error::custom)
    }
}

/// One AEAD ciphertext: random 192-bit nonce + ciphertext||tag.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Sealed {
    pub nonce: B64,
    pub ct: B64,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SlotKind {
    /// KEK derived from a WebAuthn PRF output.
    Passkey,
    /// KEK derived from a 256-bit recovery key shown once to the user.
    Recovery,
}

/// A "key slot": the DEK wrapped (encrypted) under one KEK.
/// Any single slot is enough to recover the same DEK.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Slot {
    pub kind: SlotKind,
    /// WebAuthn credential id (passkey slots only; empty otherwise).
    #[serde(default)]
    pub cred_id: B64,
    pub hkdf_salt: B64,
    pub wrapped: Sealed,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct VaultFile {
    pub version: u8,
    /// Input to the WebAuthn PRF (public, random, one per vault). The PRF
    /// *output* differs per credential, so one salt serves every passkey slot.
    pub prf_salt: B64,
    pub slots: Vec<Slot>,
    /// Named encrypted blobs (provider config, API key, session logs, ...).
    pub blobs: BTreeMap<String, Sealed>,
}

pub const FORMAT_VERSION: u8 = 1;

impl VaultFile {
    pub fn new(prf_salt: [u8; 32]) -> Self {
        Self {
            version: FORMAT_VERSION,
            prf_salt: B64(prf_salt.to_vec()),
            slots: Vec::new(),
            blobs: BTreeMap::new(),
        }
    }

    pub fn to_json(&self) -> Result<String, VaultError> {
        Ok(serde_json::to_string(self)?)
    }

    pub fn from_json(s: &str) -> Result<Self, VaultError> {
        let f: Self = serde_json::from_str(s)?;
        if f.version != FORMAT_VERSION {
            return Err(VaultError::Format("unsupported vault version"));
        }
        if f.prf_salt.0.len() != 32 {
            return Err(VaultError::Format("prf_salt must be 32 bytes"));
        }
        Ok(f)
    }

    /// Credential ids of all passkey slots (for `allowCredentials`).
    pub fn passkey_ids(&self) -> Vec<Vec<u8>> {
        self.slots
            .iter()
            .filter(|s| s.kind == SlotKind::Passkey)
            .map(|s| s.cred_id.0.clone())
            .collect()
    }

    pub fn passkey_slot(&self, cred_id: &[u8]) -> Option<&Slot> {
        self.slots
            .iter()
            .find(|s| s.kind == SlotKind::Passkey && s.cred_id.0 == cred_id)
    }

    pub fn recovery_slot(&self) -> Option<&Slot> {
        self.slots.iter().find(|s| s.kind == SlotKind::Recovery)
    }

    pub fn recovery_slots(&self) -> impl Iterator<Item = &Slot> {
        self.slots.iter().filter(|s| s.kind == SlotKind::Recovery)
    }

    /// The one-time slot a backup payload carries so the backup code alone
    /// can unwrap the DEK on the importing device and rebind a passkey.
    pub fn backup_slot(&self) -> Option<&Slot> {
        self.slots
            .iter()
            .find(|s| s.kind == SlotKind::Recovery && s.cred_id.0 == b"backup")
    }

    pub fn prf_salt_bytes(&self) -> [u8; 32] {
        let mut out = [0u8; 32];
        out.copy_from_slice(&self.prf_salt.0); // length checked in from_json
        out
    }
}
