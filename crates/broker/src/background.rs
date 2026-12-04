//! Links from local sessions to staged service-worker work, sealed by the vault.
use crate::{Broker, BrokerError, STORAGE_KEY, storage};
use std::collections::BTreeMap;

const PENDING: &str = "local_background_handoffs";

// A capability for the provider credential blob only; excludes the vault DEK,
// session keys, API keys of other profiles and OAuth host-identity key.
#[derive(serde::Serialize, serde::Deserialize)]
#[serde(untagged)]
pub(crate) enum PlanCapability {
    Extension {
        access: zeroize::Zeroizing<String>,
    },
    Direct {
        path: String,
        label: String,
        key: zeroize::Zeroizing<[u8; 32]>,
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
