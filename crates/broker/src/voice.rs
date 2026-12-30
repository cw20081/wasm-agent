//! Foreground-only speech routing. Settings are shared across chat and Apps,
//! but only the unlocked host gets the broker; guests cannot supply a URL or
//! read a credential. No speech request uses an LLM's OAuth/API credential.
use crate::{Broker, BrokerError, STORAGE_KEY, storage};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use vault::VaultFile;
use zeroize::Zeroizing;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Lane {
    Stt,
    Tts,
}
impl Lane {
    fn parse(lane: &str) -> Result<Self, BrokerError> {
        match lane {
            "stt" => Ok(Self::Stt),
            "tts" => Ok(Self::Tts),
            _ => Err(invalid()),
        }
    }
    fn label(self) -> &'static str {
        match self {
            Self::Stt => "voice/stt/settings",
            Self::Tts => "voice/tts/settings",
        }
    }
    fn secret(self) -> &'static str {
        match self {
            Self::Stt => "voice/stt/secret",
            Self::Tts => "voice/tts/secret",
        }
    }
    fn prefix(self) -> &'static str {
        match self {
            Self::Stt => "stt",
            Self::Tts => "tts",
        }
    }
}

fn invalid() -> BrokerError {
    BrokerError::Agent("Invalid speech provider configuration".into())
}
fn changed() -> BrokerError {
    BrokerError::Agent("Speech provider settings changed. Retry.".into())
}

#[derive(Default, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Kind {
    #[default]
    Browser,
    Remote,
    Plugin,
}

#[derive(Default, Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Transport {
    #[default]
    Direct,
    Extension,
    Userscript,
}

#[derive(Default, Serialize, Deserialize, Clone)]
#[serde(default, deny_unknown_fields)]
pub(crate) struct Config {
    kind: Kind,
    pub(crate) endpoint: String,
    pub(crate) transport: Transport,
    pub(crate) model: String,
    language: String,
    pub(crate) voice: String,
    plugin: String,
    operation: String,
    revision: String, // pinned installation revision, not provider edit token
}

#[derive(Serialize, Deserialize)]
struct Entry {
    config: Config,
    key: String,
}

fn valid_token(value: &str, max: usize) -> bool {
    !value.trim().is_empty() && value.len() <= max && !value.chars().any(char::is_control)
}
fn endpoint(raw: &str) -> Result<String, BrokerError> {
    // No implicit cookies, redirects, query keys, fragments or userinfo.
    // Direct HTTP is reserved for a deliberately configured loopback server.
    if !valid_token(raw, 2048) || raw.contains('\\') || raw.trim() != raw {
        return Err(invalid());
    }
    let u = url::Url::parse(raw).map_err(|_| invalid())?;
    let local = match u.host() {
        Some(url::Host::Domain(name)) => name == "localhost",
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        None => return Err(invalid()),
    };
    if !(u.scheme() == "https" || (u.scheme() == "http" && local))
        || !u.username().is_empty()
        || u.password().is_some()
        || u.query().is_some()
        || u.fragment().is_some()
    {
        return Err(invalid());
    }
    Ok(u.to_string())
}

impl Config {
    fn normalized(self, lane: Lane) -> Result<Self, BrokerError> {
        // UI canonicalizes with Intl.getCanonicalLocales. Bound the persisted
        // value independently without narrowing the product to its UI languages.
        let language = self.language;
        if !language.is_empty() {
            let mut parts = language.split('-');
            let primary = parts.next().unwrap_or("");
            if language.len() > 48
                || !(2..=8).contains(&primary.len())
                || !primary.bytes().all(|b| b.is_ascii_alphabetic())
                || !parts.all(|p| {
                    (1..=8).contains(&p.len()) && p.bytes().all(|b| b.is_ascii_alphanumeric())
                })
            {
                return Err(invalid());
            }
        }
        Ok(match self.kind {
            Kind::Browser => Self {
                language,
                ..Self::default()
            },
            Kind::Remote => {
                if !valid_token(&self.model, 256)
                    || (lane == Lane::Tts && !valid_token(&self.voice, 256))
                {
                    return Err(invalid());
                }
                Self {
                    kind: Kind::Remote,
                    language,
                    endpoint: endpoint(&self.endpoint)?,
                    transport: self.transport,
                    model: self.model,
                    voice: if lane == Lane::Tts {
                        self.voice
                    } else {
                        String::new()
                    },
                    ..Self::default()
                }
            }
            Kind::Plugin => {
                if !valid_token(&self.plugin, 256)
                    || !valid_token(&self.operation, 256)
                    || !valid_token(&self.revision, 256)
                {
                    return Err(invalid());
                }
                Self {
                    kind: Kind::Plugin,
                    language,
                    plugin: self.plugin,
                    operation: self.operation,
                    revision: self.revision,
                    ..Self::default()
                }
            }
        })
    }
}

impl Broker {
    fn voice_entry(&self, lane: Lane, file: &VaultFile) -> Result<Entry, BrokerError> {
        match file.blobs.get(lane.label()) {
            Some(blob) => Ok(serde_json::from_slice(
                &self.vault.open(lane.label(), blob)?,
            )?),
            None => Ok(Entry {
                config: Config::default(),
                key: format!("{}:0", lane.prefix()),
            }),
        }
    }
    fn voice_public(&self, lane: Lane, file: &VaultFile) -> Result<Value, BrokerError> {
        let entry = self.voice_entry(lane, file)?;
        let mut out = json!(entry.config);
        out["key"] = json!(entry.key);
        out["hasSecret"] = json!(file.blobs.contains_key(lane.secret()));
        Ok(out)
    }
    /// Redacted configuration only. No plaintext audio or transcript is retained.
    pub fn voice_settings(&self, lane: &str) -> Result<Value, BrokerError> {
        let lane = Lane::parse(lane)?;
        self.voice_public(lane, &self.profile_file()?.0)
    }
    fn set_voice_in_file(
        &self,
        file: &mut VaultFile,
        lane: Lane,
        mut next: Value,
        secret: Option<Zeroizing<String>>,
        expected: &str,
    ) -> Result<(), BrokerError> {
        if let Some(obj) = next.as_object_mut() {
            obj.remove("key");
            obj.remove("hasSecret");
        }
        let config: Config = serde_json::from_value(next).map_err(|_| invalid())?;
        let config = config.normalized(lane)?;
        let prev = self.voice_entry(lane, file)?;
        if prev.key != expected {
            return Err(changed());
        }
        if secret
            .as_ref()
            .is_some_and(|x| x.len() > 8185 || !x.as_bytes().iter().all(|b| b.is_ascii_graphic()))
        {
            return Err(invalid());
        }
        if secret.as_ref().is_some_and(|s| !s.is_empty())
            && (config.kind != Kind::Remote
                || (config.transport != Transport::Direct
                    && !config.endpoint.starts_with("https://")))
        {
            return Err(invalid());
        }

        // Changing any part of the destination invalidates a retained secret.
        // An explicit empty string removes it, while None means keep only on
        // the exact same remote endpoint in this lane. Never inherit LLM auth.
        let mut nonce = [0u8; 16];
        getrandom::fill(&mut nonce)
            .map_err(|_| BrokerError::Agent("Secure randomness unavailable".into()))?;
        let key = format!("{}:{:032x}", lane.prefix(), u128::from_be_bytes(nonce));
        // Tie each credential to its exact sealed configuration revision.
        // A stale credential blob cannot be pasted beside another destination.
        let new_label = format!("{}/{}", lane.secret(), key);
        let seal = match secret {
            Some(s) if !s.is_empty() => Some(self.vault.seal(&new_label, s.as_bytes())?),
            None if config.kind == Kind::Remote
                && prev.config.kind == Kind::Remote
                && config.endpoint == prev.config.endpoint
                && config.transport == prev.config.transport =>
            {
                file.blobs
                    .get(lane.secret())
                    .map(|old| {
                        let value = self
                            .vault
                            .open(&format!("{}/{}", lane.secret(), prev.key), old)?;
                        self.vault.seal(&new_label, &value)
                    })
                    .transpose()?
            }
            _ => None,
        };
        if let Some(sealed) = seal {
            file.blobs.insert(lane.secret().into(), sealed);
        } else {
            file.blobs.remove(lane.secret());
        }
        let entry = Entry { config, key };
        file.blobs.insert(
            lane.label().into(),
            self.vault
                .seal(lane.label(), &serde_json::to_vec(&entry)?)?,
        );
        Ok(())
    }
    pub fn save_voice_settings(
        &self,
        lane: &str,
        next: Value,
        secret: Option<Zeroizing<String>>,
        expected: &str,
    ) -> Result<(), BrokerError> {
        let lane = Lane::parse(lane)?;
        let (mut file, _) = self.profile_file()?;
        self.set_voice_in_file(&mut file, lane, next, secret, expected)?;
        storage::set(STORAGE_KEY, &file.to_json()?)
    }
    #[cfg(target_arch = "wasm32")]
    fn voice_destination(
        &self,
        lane: Lane,
        key: &str,
        file: &VaultFile,
    ) -> Result<Config, BrokerError> {
        let entry = self.voice_entry(lane, file)?;
        if entry.key != key || entry.config.kind != Kind::Remote {
            return Err(changed());
        }
        entry.config.normalized(lane)
    }
    #[cfg(target_arch = "wasm32")]
    pub fn voice_endpoint(&self, lane: &str, key: &str) -> Result<String, BrokerError> {
        Ok(self
            .voice_destination(Lane::parse(lane)?, key, &self.profile_file()?.0)?
            .endpoint)
    }
    // Called synchronously immediately after the UI rechecks its unlocked
    // client after the origin grant. Do not retain the Broker across fetch.
    #[cfg(target_arch = "wasm32")]
    pub fn dispatch_voice(
        &self,
        lane: &str,
        key: &str,
        payload: &wasm_bindgen::JsValue,
        language: &str,
        signal: &web_sys::AbortSignal,
        current: &js_sys::Function,
    ) -> Result<js_sys::Promise, BrokerError> {
        let lane = Lane::parse(lane)?;
        let (file, _) = self.profile_file()?;
        let config = self.voice_destination(lane, key, &file)?;
        let secret = file
            .blobs
            .get(lane.secret())
            .map(|s| self.vault.open(&format!("{}/{}", lane.secret(), key), s))
            .transpose()?;
        crate::fetch::dispatch_voice(
            lane,
            &config,
            secret.as_ref().map(|s| s.as_slice()),
            payload,
            language,
            signal,
            current,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{ProviderConfig, ProviderKind, provision};
    fn broker_file() -> (Broker, VaultFile) {
        let mut cfg = ProviderConfig::new(ProviderKind::OpenAi, "test");
        cfg.requires_auth = false;
        let p = provision::provision_recovery_only(&cfg, "", [2; 32]).unwrap();
        (Broker::from_unlocked(p.vault, &p.file).unwrap(), p.file)
    }
    fn remote(ep: &str) -> Value {
        json!({"kind":"remote","model":"model","voice":"voice","endpoint":ep})
    }
    #[test]
    fn endpoint_policy() {
        for ep in [
            "https://u:p@example.org/stt",
            "http://example.org/",
            "https://x.test/v1?key=abc",
            "file:///voice",
            "http://localhost.test/",
            "https://x.test/#test",
            "https://x.test/\n",
        ] {
            assert!(endpoint(ep).is_err(), "{ep}");
        }
        for ep in [
            "https://example.org/path",
            "http://[::1]:8080/s",
            "http://localhost:1234/v1",
            "http://127.0.0.1:3000/s",
        ] {
            assert!(endpoint(ep).is_ok());
        }
    }
    #[test]
    fn explicit_language_across_all_routes_and_transport_change_forgets_secret() {
        let (b, mut f) = broker_file();
        for kind in ["browser", "remote", "plugin"] {
            let old = b.voice_public(Lane::Stt, &f).unwrap();
            let next = json!({"kind":kind,"language":"zh-Hant-TW","endpoint":"https://example.test/voice",
                    "model":"model","plugin":"plugin","operation":"transcribe","revision":"pinned"});
            b.set_voice_in_file(&mut f, Lane::Stt, next, None, old["key"].as_str().unwrap())
                .unwrap();
            assert_eq!(
                b.voice_public(Lane::Stt, &f).unwrap()["language"],
                "zh-Hant-TW"
            );
        }
        let mut next = remote("https://voice.example/say");
        next["transport"] = json!("extension");
        b.set_voice_in_file(
            &mut f,
            Lane::Tts,
            next.clone(),
            Some(Zeroizing::new("fixture".to_owned())),
            "tts:0",
        )
        .unwrap();
        let old = b.voice_public(Lane::Tts, &f).unwrap();
        next["language"] = json!("invalid_locale");
        assert!(
            b.set_voice_in_file(
                &mut f,
                Lane::Tts,
                next.clone(),
                None,
                old["key"].as_str().unwrap()
            )
            .is_err()
        );
        next["language"] = json!("en-US");
        next["transport"] = json!("userscript");
        b.set_voice_in_file(&mut f, Lane::Tts, next, None, old["key"].as_str().unwrap())
            .unwrap();
        assert_eq!(b.voice_public(Lane::Tts, &f).unwrap()["hasSecret"], false);
    }
    #[test]
    fn lanes_secrets_revision_and_destination_binding() {
        let (b, mut f) = broker_file();
        let (stt, tts) = (Lane::Stt, Lane::Tts);
        let original = b.voice_public(stt, &f).unwrap();
        assert_eq!(original["kind"], "browser");
        let ep = "https://one.test/stt";
        b.set_voice_in_file(
            &mut f,
            stt,
            remote(ep),
            Some(Zeroizing::new("SECRET-ONLY-MARKER".into())),
            "stt:0",
        )
        .unwrap();
        let old_credential = f.blobs[stt.secret()].clone();
        let first = b.voice_public(stt, &f).unwrap();
        assert_eq!(first["hasSecret"], true);
        assert!(!first.to_string().contains("SECRET-ONLY-MARKER"));
        let raw = f.to_json().unwrap();
        assert!(!raw.contains(ep));
        assert!(!raw.contains("SECRET-ONLY-MARKER"));
        assert_eq!(b.voice_public(tts, &f).unwrap()["kind"], "browser");
        assert!(
            b.set_voice_in_file(&mut f, stt, remote(ep), None, "stt:0")
                .is_err()
        );
        b.set_voice_in_file(
            &mut f,
            stt,
            remote(ep),
            None,
            first["key"].as_str().unwrap(),
        )
        .unwrap();
        let saved = b.voice_public(stt, &f).unwrap();
        assert_eq!(saved["hasSecret"], true);
        assert_ne!(first["key"], saved["key"]);
        let label = format!("{}/{}", stt.secret(), saved["key"].as_str().unwrap());
        assert!(b.vault.open(&label, &old_credential).is_err());
        assert_eq!(
            &*b.vault.open(&label, &f.blobs[stt.secret()]).unwrap(),
            b"SECRET-ONLY-MARKER"
        );
        b.set_voice_in_file(
            &mut f,
            stt,
            remote("https://one.test/other"),
            None,
            saved["key"].as_str().unwrap(),
        )
        .unwrap();
        assert_eq!(b.voice_public(stt, &f).unwrap()["hasSecret"], false);
        assert!(
            b.set_voice_in_file(
                &mut f,
                tts,
                json!({"kind":"plugin","plugin":"a","operation":"b"}),
                None,
                "tts:0"
            )
            .is_err()
        );
        assert!(
            b.set_voice_in_file(
                &mut f,
                tts,
                remote(ep),
                Some(Zeroizing::new("a\nb".into())),
                "tts:0"
            )
            .is_err()
        );
    }
}
