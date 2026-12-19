//! # vault
//!
//! Key hierarchy:
//!
//! ```text
//!   passkey --WebAuthn PRF--> prf_out ──HKDF(salt_i)──> KEK_i ─┐
//!   recovery key (256 bit) ──HKDF(salt_j)──────────────> KEK_j ─┤ unwrap
//!                                                               ▼
//!                                         DEK (random 256 bit, per vault)
//!                                               │ HKDF(label)
//!                                               ▼
//!                               per-purpose data key ──> XChaCha20-Poly1305 blobs
//! ```
//!
//! * The DEK is generated at runtime from the OS/browser CSPRNG. Nothing
//!   secret is ever compiled into the binary, so every user who downloads the
//!   same `.wasm` ends up with a different, independent key.
//! * Persisted state ([`VaultFile`]) contains only wrapped DEKs and ciphertext.
//! * The unlocked [`Vault`] holds the DEK in a `Zeroizing` buffer; it is wiped
//!   on drop. It deliberately has no `Clone`, no `Serialize`, and a redacted `Debug`.
//!
//! This crate performs **no I/O** and touches **no JS**. Entropy comes from
//! `getrandom` (-> `crypto.getRandomValues` on wasm32-unknown-unknown).

pub mod backup;
mod file;

use chacha20poly1305::{
    XChaCha20Poly1305,
    aead::{Aead, KeyInit, Payload},
};
use hkdf::Hkdf;
use sha2::Sha256;
use zeroize::Zeroizing;

pub use file::{B64, FORMAT_VERSION, Sealed, Slot, SlotKind, VaultFile};

#[derive(Debug, thiserror::Error)]
pub enum VaultError {
    #[error("random number generator unavailable")]
    Rng,
    #[error("encryption failed")]
    Encrypt,
    #[error("decryption failed (wrong key, wrong label, or tampered data)")]
    Decrypt,
    #[error("malformed vault data: {0}")]
    Format(&'static str),
    #[error("invalid recovery key")]
    BadRecoveryKey,
    #[error("json: {0}")]
    Json(#[from] serde_json::Error),
}

const KEK_INFO_PASSKEY: &[u8] = b"wasm-agent/kek/v1/passkey";
const KEK_INFO_RECOVERY: &[u8] = b"wasm-agent/kek/v1/recovery";
const DEK_AAD: &[u8] = b"wasm-agent/dek/v1";
const DATA_PREFIX: &[u8] = b"wasm-agent/data/v1|";

/// `N` random bytes from the platform CSPRNG.
pub fn random_bytes<const N: usize>() -> Result<[u8; N], VaultError> {
    let mut b = [0u8; N];
    getrandom::fill(&mut b).map_err(|_| VaultError::Rng)?;
    Ok(b)
}

fn derive_key(ikm: &[u8], salt: Option<&[u8]>, info: &[&[u8]]) -> Zeroizing<[u8; 32]> {
    let hk = Hkdf::<Sha256>::new(salt, ikm);
    let mut okm = Zeroizing::new([0u8; 32]);
    hk.expand_multi_info(info, &mut okm[..])
        .expect("32 bytes is a valid HKDF-SHA256 output length");
    okm
}

fn aead_seal(key: &[u8; 32], aad: &[u8], plaintext: &[u8]) -> Result<Sealed, VaultError> {
    let nonce = random_bytes::<24>()?;
    let cipher = XChaCha20Poly1305::new(key.into());
    let ct = cipher
        .encrypt(
            (&nonce).into(),
            Payload {
                msg: plaintext,
                aad,
            },
        )
        .map_err(|_| VaultError::Encrypt)?;
    Ok(Sealed {
        nonce: B64(nonce.to_vec()),
        ct: B64(ct),
    })
}

fn aead_open(
    key: &[u8; 32],
    aad: &[u8],
    sealed: &Sealed,
) -> Result<Zeroizing<Vec<u8>>, VaultError> {
    let nonce: [u8; 24] = sealed
        .nonce
        .0
        .as_slice()
        .try_into()
        .map_err(|_| VaultError::Format("nonce must be 24 bytes"))?;
    let cipher = XChaCha20Poly1305::new(key.into());
    cipher
        .decrypt(
            (&nonce).into(),
            Payload {
                msg: &sealed.ct.0,
                aad,
            },
        )
        .map(Zeroizing::new)
        .map_err(|_| VaultError::Decrypt)
}

/// Bind a wrapped DEK to its slot metadata so slots can't be swapped around.
fn slot_aad(kind: SlotKind, cred_id: &[u8]) -> Vec<u8> {
    let mut v = DEK_AAD.to_vec();
    v.push(match kind {
        SlotKind::Passkey => 1,
        SlotKind::Recovery => 2,
    });
    v.extend_from_slice(&(cred_id.len() as u32).to_be_bytes());
    v.extend_from_slice(cred_id);
    v
}

fn kek_info(kind: SlotKind) -> &'static [u8] {
    match kind {
        SlotKind::Passkey => KEK_INFO_PASSKEY,
        SlotKind::Recovery => KEK_INFO_RECOVERY,
    }
}

fn data_aad(label: &str) -> Vec<u8> {
    let mut v = DATA_PREFIX.to_vec();
    v.extend_from_slice(label.as_bytes());
    v
}

/// 256-bit recovery key. Shown to the user exactly once at setup.
pub struct RecoveryKey(Zeroizing<[u8; 32]>);

impl RecoveryKey {
    pub fn generate() -> Result<Self, VaultError> {
        Ok(Self(Zeroizing::new(random_bytes::<32>()?)))
    }

    /// `XXXXXXXX-XXXXXXXX-…` (8 groups of 8 hex digits).
    pub fn to_display(&self) -> Zeroizing<String> {
        const HEX: &[u8; 16] = b"0123456789ABCDEF";
        let mut s = Zeroizing::new(String::with_capacity(71));
        for (i, byte) in self.0.iter().enumerate() {
            if i > 0 && i % 4 == 0 {
                s.push('-');
            }
            s.push(HEX[(byte >> 4) as usize] as char);
            s.push(HEX[(byte & 0xf) as usize] as char);
        }
        s
    }

    /// Accepts upper/lower case and ignores `-`, spaces and newlines.
    pub fn parse(text: &str) -> Result<Self, VaultError> {
        let mut out = Zeroizing::new([0u8; 32]);
        let mut n = 0usize;
        let mut hi: Option<u8> = None;
        for c in text.chars() {
            if matches!(c, '-' | ' ' | '\n' | '\r' | '\t') {
                continue;
            }
            let v = c.to_digit(16).ok_or(VaultError::BadRecoveryKey)? as u8;
            match hi.take() {
                None => hi = Some(v),
                Some(h) => {
                    if n >= 32 {
                        return Err(VaultError::BadRecoveryKey);
                    }
                    out[n] = (h << 4) | v;
                    n += 1;
                }
            }
        }
        if n != 32 || hi.is_some() {
            return Err(VaultError::BadRecoveryKey);
        }
        Ok(Self(out))
    }
}

/// An **unlocked** vault: owns the DEK. Dropping it wipes the key.
pub struct Vault {
    dek: Zeroizing<[u8; 32]>,
}

impl std::fmt::Debug for Vault {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Vault(<redacted>)")
    }
}

impl Vault {
    /// Create a brand-new vault with a fresh random DEK.
    pub fn generate() -> Result<Self, VaultError> {
        Ok(Self {
            dek: Zeroizing::new(random_bytes::<32>()?),
        })
    }

    fn wrap(&self, kind: SlotKind, cred_id: &[u8], secret: &[u8; 32]) -> Result<Slot, VaultError> {
        let hkdf_salt = random_bytes::<32>()?;
        let kek = derive_key(secret, Some(&hkdf_salt), &[kek_info(kind)]);
        let wrapped = aead_seal(&kek, &slot_aad(kind, cred_id), &self.dek[..])?;
        Ok(Slot {
            kind,
            cred_id: B64(cred_id.to_vec()),
            hkdf_salt: B64(hkdf_salt.to_vec()),
            wrapped,
        })
    }

    /// Wrap the DEK under a KEK derived from a WebAuthn PRF output.
    pub fn add_passkey_slot(
        &self,
        cred_id: &[u8],
        prf_output: &[u8; 32],
    ) -> Result<Slot, VaultError> {
        self.wrap(SlotKind::Passkey, cred_id, prf_output)
    }

    /// Wrap the DEK under a fresh recovery key. Show the key to the user once.
    pub fn add_recovery_slot(&self) -> Result<(Slot, RecoveryKey), VaultError> {
        let key = RecoveryKey::generate()?;
        let slot = self.wrap(SlotKind::Recovery, &[], &key.0)?;
        Ok((slot, key))
    }

    /// Wrap the DEK under an existing recovery key, tagged with `cred_id`
    /// (e.g. `b"backup"` for the one-time slot inside a backup payload).
    /// Unlocking that slot is the cryptographic proof the key is correct:
    /// the AEAD tag only verifies under the right KEK.
    pub fn add_recovery_slot_with_key(
        &self,
        key: &RecoveryKey,
        cred_id: &[u8],
    ) -> Result<Slot, VaultError> {
        self.wrap(SlotKind::Recovery, cred_id, &key.0)
    }

    fn unwrap_slot(slot: &Slot, secret: &[u8; 32]) -> Result<Self, VaultError> {
        let kek = derive_key(secret, Some(&slot.hkdf_salt.0), &[kek_info(slot.kind)]);
        let dek_bytes = aead_open(&kek, &slot_aad(slot.kind, &slot.cred_id.0), &slot.wrapped)?;
        let dek: [u8; 32] = dek_bytes
            .as_slice()
            .try_into()
            .map_err(|_| VaultError::Format("DEK must be 32 bytes"))?;
        Ok(Self {
            dek: Zeroizing::new(dek),
        })
    }

    /// Unlock with a passkey slot + the PRF output the authenticator returned.
    pub fn unlock_passkey(slot: &Slot, prf_output: &[u8; 32]) -> Result<Self, VaultError> {
        if slot.kind != SlotKind::Passkey {
            return Err(VaultError::Format("not a passkey slot"));
        }
        Self::unwrap_slot(slot, prf_output)
    }

    /// Unlock with the recovery slot + the user's recovery key.
    pub fn unlock_recovery(slot: &Slot, key: &RecoveryKey) -> Result<Self, VaultError> {
        if slot.kind != SlotKind::Recovery {
            return Err(VaultError::Format("not a recovery slot"));
        }
        Self::unwrap_slot(slot, &key.0)
    }

    fn data_key(&self, label: &str) -> Zeroizing<[u8; 32]> {
        derive_key(&self.dek[..], None, &[DATA_PREFIX, label.as_bytes()])
    }

    /// Encrypt `plaintext` for `label` (e.g. `"api_key"`, `"session/2026-11-06"`).
    /// The label is authenticated: a blob cannot be replayed under another label.
    pub fn seal(&self, label: &str, plaintext: &[u8]) -> Result<Sealed, VaultError> {
        aead_seal(&self.data_key(label), &data_aad(label), plaintext)
    }

    pub fn open(&self, label: &str, sealed: &Sealed) -> Result<Zeroizing<Vec<u8>>, VaultError> {
        aead_open(&self.data_key(label), &data_aad(label), sealed)
    }

    /// Delegate exactly one blob purpose, never the vault DEK. The caller must
    /// encrypt this capability before persistence and zeroize its runtime copy.
    pub fn purpose_key(&self, label: &str) -> Zeroizing<[u8; 32]> {
        self.data_key(label)
    }

    pub fn seal_purpose(key: &[u8; 32], label: &str, plain: &[u8]) -> Result<Sealed, VaultError> {
        aead_seal(key, &data_aad(label), plain)
    }

    pub fn open_purpose(
        key: &[u8; 32],
        label: &str,
        sealed: &Sealed,
    ) -> Result<Zeroizing<Vec<u8>>, VaultError> {
        aead_open(key, &data_aad(label), sealed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn delegated_purpose_key_cannot_open_other_blobs_and_rotates_shared_credential() {
        let vault = Vault::generate().unwrap();
        let label = "blob:provider/chatgpt-plan/credential";
        let key = vault.purpose_key(label);
        let original = vault.seal(label, b"old token").unwrap();
        assert_eq!(
            &*Vault::open_purpose(&key, label, &original).unwrap(),
            b"old token"
        );
        let rotated = Vault::seal_purpose(&key, label, b"rotated token").unwrap();
        assert_eq!(&*vault.open(label, &rotated).unwrap(), b"rotated token");
        let other = vault.seal("api_key", b"another provider secret").unwrap();
        assert!(Vault::open_purpose(&key, "api_key", &other).is_err());
        assert!(Vault::open_purpose(&key, "blob:session/private", &original).is_err());
    }

    fn fake_prf() -> [u8; 32] {
        random_bytes::<32>().unwrap()
    }

    #[test]
    fn seal_open_roundtrip() {
        let v = Vault::generate().unwrap();
        let s = v.seal("api_key", b"sk-test-123").unwrap();
        assert_eq!(&**v.open("api_key", &s).unwrap(), b"sk-test-123");
    }

    #[test]
    fn ciphertext_does_not_contain_plaintext() {
        let v = Vault::generate().unwrap();
        let s = v.seal("api_key", b"sk-very-recognizable-secret").unwrap();
        let hay = &s.ct.0;
        assert!(!hay.windows(10).any(|w| w == b"recognizab"));
    }

    #[test]
    fn same_plaintext_gets_fresh_nonce_each_time() {
        let v = Vault::generate().unwrap();
        let a = v.seal("x", b"same").unwrap();
        let b = v.seal("x", b"same").unwrap();
        assert_ne!(a.nonce, b.nonce);
        assert_ne!(a.ct, b.ct);
    }

    #[test]
    fn label_is_authenticated() {
        let v = Vault::generate().unwrap();
        let s = v.seal("api_key", b"secret").unwrap();
        assert!(matches!(
            v.open("provider_config", &s),
            Err(VaultError::Decrypt)
        ));
    }

    #[test]
    fn tampered_ciphertext_is_rejected() {
        let v = Vault::generate().unwrap();
        let mut s = v.seal("x", b"hello world").unwrap();
        s.ct.0[0] ^= 1;
        assert!(matches!(v.open("x", &s), Err(VaultError::Decrypt)));
    }

    #[test]
    fn passkey_slot_unlocks_same_dek() {
        let v = Vault::generate().unwrap();
        let prf = fake_prf();
        let slot = v.add_passkey_slot(b"cred-1", &prf).unwrap();
        let blob = v.seal("api_key", b"k").unwrap();

        let v2 = Vault::unlock_passkey(&slot, &prf).unwrap();
        assert_eq!(&**v2.open("api_key", &blob).unwrap(), b"k");
    }

    #[test]
    fn wrong_prf_output_cannot_unlock() {
        let v = Vault::generate().unwrap();
        let slot = v.add_passkey_slot(b"cred-1", &fake_prf()).unwrap();
        assert!(matches!(
            Vault::unlock_passkey(&slot, &fake_prf()),
            Err(VaultError::Decrypt)
        ));
    }

    #[test]
    fn slot_metadata_is_bound_to_wrapped_dek() {
        let v = Vault::generate().unwrap();
        let prf = fake_prf();
        let mut slot = v.add_passkey_slot(b"cred-1", &prf).unwrap();
        slot.cred_id = B64(b"cred-2".to_vec()); // swapped credential id
        assert!(Vault::unlock_passkey(&slot, &prf).is_err());
    }

    #[test]
    fn recovery_key_roundtrip_and_unlock() {
        let v = Vault::generate().unwrap();
        let (slot, key) = v.add_recovery_slot().unwrap();
        let blob = v.seal("api_key", b"k").unwrap();

        let shown = key.to_display();
        assert_eq!(shown.len(), 8 * 8 + 7); // 64 hex digits + 7 dashes
        let parsed = RecoveryKey::parse(&shown.to_lowercase()).unwrap();
        let v2 = Vault::unlock_recovery(&slot, &parsed).unwrap();
        assert_eq!(&**v2.open("api_key", &blob).unwrap(), b"k");
    }

    #[test]
    fn recovery_key_parse_rejects_garbage() {
        assert!(RecoveryKey::parse("").is_err());
        assert!(RecoveryKey::parse("zz").is_err());
        assert!(RecoveryKey::parse(&"ab".repeat(31)).is_err()); // too short
        assert!(RecoveryKey::parse(&"ab".repeat(33)).is_err()); // too long
        assert!(RecoveryKey::parse(&format!("{}a", "ab".repeat(32))).is_err()); // odd digit
    }

    #[test]
    fn two_passkeys_and_recovery_all_reach_same_dek() {
        let v = Vault::generate().unwrap();
        let (prf_a, prf_b) = (fake_prf(), fake_prf());
        let slots = [
            v.add_passkey_slot(b"A", &prf_a).unwrap(),
            v.add_passkey_slot(b"B", &prf_b).unwrap(),
        ];
        let (rslot, rkey) = v.add_recovery_slot().unwrap();
        let blob = v.seal("t", b"data").unwrap();

        for (slot, prf) in slots.iter().zip([&prf_a, &prf_b]) {
            let u = Vault::unlock_passkey(slot, prf).unwrap();
            assert_eq!(&**u.open("t", &blob).unwrap(), b"data");
        }
        let u = Vault::unlock_recovery(&rslot, &rkey).unwrap();
        assert_eq!(&**u.open("t", &blob).unwrap(), b"data");
    }

    /// The property the design hinges on: same code, different users,
    /// independent keys. (Nothing user-specific is baked into the binary.)
    #[test]
    fn independent_vaults_cannot_read_each_other() {
        let a = Vault::generate().unwrap();
        let b = Vault::generate().unwrap();
        let blob = a.seal("api_key", b"alice's key").unwrap();
        assert!(matches!(b.open("api_key", &blob), Err(VaultError::Decrypt)));
    }

    #[test]
    fn vault_file_json_roundtrip_contains_no_plaintext() {
        let v = Vault::generate().unwrap();
        let prf = fake_prf();
        let mut f = VaultFile::new(random_bytes::<32>().unwrap());
        f.slots.push(v.add_passkey_slot(b"cred", &prf).unwrap());
        f.blobs.insert(
            "api_key".into(),
            v.seal("api_key", b"PLAINTEXT-MARKER").unwrap(),
        );

        let json = f.to_json().unwrap();
        assert!(!json.contains("PLAINTEXT-MARKER"));

        let g = VaultFile::from_json(&json).unwrap();
        let slot = g.passkey_slot(b"cred").unwrap();
        let u = Vault::unlock_passkey(slot, &prf).unwrap();
        assert_eq!(
            &**u.open("api_key", &g.blobs["api_key"]).unwrap(),
            b"PLAINTEXT-MARKER"
        );
        assert_eq!(g.passkey_ids(), vec![b"cred".to_vec()]);
    }

    #[test]
    fn vault_file_rejects_bad_version_and_salt() {
        let mut f = VaultFile::new([0u8; 32]);
        f.version = 99;
        assert!(VaultFile::from_json(&f.to_json().unwrap()).is_err());

        let mut g = VaultFile::new([0u8; 32]);
        g.prf_salt = B64(vec![1, 2, 3]);
        assert!(VaultFile::from_json(&g.to_json().unwrap()).is_err());
    }

    #[test]
    fn debug_never_prints_key_material() {
        let v = Vault::generate().unwrap();
        assert_eq!(format!("{v:?}"), "Vault(<redacted>)");
    }
}
