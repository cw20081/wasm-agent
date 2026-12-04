//! Pure (browser-free) vault provisioning, so it can be unit-tested natively.

use vault::{RecoveryKey, Vault, VaultFile};

use crate::{BLOB_API_KEY, BLOB_CONFIG, BrokerError};
use llm::ProviderConfig;

pub struct Provisioned {
    pub vault: Vault,
    pub file: VaultFile,
    pub recovery: RecoveryKey,
}

/// Build a brand-new vault: random DEK, an optional passkey slot, one recovery slot,
/// and the provider config + API key sealed under the DEK.
fn build(
    cfg: &ProviderConfig,
    api_key: &str,
    prf_salt: [u8; 32],
    passkey: Option<(&[u8], &[u8; 32])>,
) -> Result<Provisioned, BrokerError> {
    cfg.validate()?;
    cfg.validate_secret(api_key)?;

    let vault = Vault::generate()?;
    let mut file = VaultFile::new(prf_salt);
    if let Some((cred_id, prf_output)) = passkey {
        file.slots
            .push(vault.add_passkey_slot(cred_id, prf_output)?);
    }
    let (recovery_slot, recovery) = vault.add_recovery_slot()?;
    file.slots.push(recovery_slot);

    file.blobs.insert(
        BLOB_CONFIG.into(),
        vault.seal(BLOB_CONFIG, &serde_json::to_vec(cfg)?)?,
    );
    file.blobs.insert(
        BLOB_API_KEY.into(),
        vault.seal(BLOB_API_KEY, api_key.as_bytes())?,
    );

    Ok(Provisioned {
        vault,
        file,
        recovery,
    })
}

pub fn provision(
    cfg: &ProviderConfig,
    api_key: &str,
    prf_salt: [u8; 32],
    cred_id: &[u8],
    prf_output: &[u8; 32],
) -> Result<Provisioned, BrokerError> {
    build(cfg, api_key, prf_salt, Some((cred_id, prf_output)))
}

/// Authenticator has no usable PRF: recovery-key-only vault.
pub fn provision_recovery_only(
    cfg: &ProviderConfig,
    api_key: &str,
    prf_salt: [u8; 32],
) -> Result<Provisioned, BrokerError> {
    build(cfg, api_key, prf_salt, None)
}
