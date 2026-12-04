//! Persistence for the (ciphertext-only) vault file.
//!
//! localStorage keeps this template simple. For real use switch to IndexedDB or
//! OPFS (bigger quota, usable from Workers) and sync the same JSON to a cloud drive.

use crate::error::BrokerError;

fn local() -> Result<web_sys::Storage, BrokerError> {
    web_sys::window()
        .ok_or_else(|| BrokerError::Web("no window object".into()))?
        .local_storage()?
        .ok_or_else(|| BrokerError::Web("localStorage is unavailable".into()))
}

pub fn get(key: &str) -> Result<Option<String>, BrokerError> {
    Ok(local()?.get_item(key)?)
}

pub fn set(key: &str, value: &str) -> Result<(), BrokerError> {
    Ok(local()?.set_item(key, value)?)
}
