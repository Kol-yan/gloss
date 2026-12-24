//! Provider credentials stay behind this interface. The production backend
//! uses the operating-system credential store; tests inject an in-memory one.

use serde::{Deserialize, Serialize};
#[cfg(test)]
use std::collections::HashMap;
#[cfg(test)]
use std::sync::Mutex;

use crate::api::{self, ApiError, ApiResult, Session};

#[cfg(target_os = "macos")]
#[allow(dead_code)]
const KEYCHAIN_SERVICE: &str = "com.gloss.desktop.provider-keys";
const PROVIDERS: &[&str] = &[
    "groq",
    "soniox",
    "elevenlabs",
    "vercel",
    "openrouter",
    "meta",
    "gemini-compatible",
    "openai",
    "cerebras",
    "mistral",
    "deepseek",
    "custom",
    "local",
];

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderKeyCredential {
    pub provider: String,
    pub key: String,
    pub label: Option<String>,
    pub address: Option<String>,
    pub models: Vec<String>,
    pub added_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProviderKeyStoreError {
    #[cfg(not(test))]
    Unavailable,
    InvalidData,
}

pub trait ProviderKeyStore: Send + Sync {
    fn get(&self, provider: &str) -> Result<Option<ProviderKeyCredential>, ProviderKeyStoreError>;
    fn set(&self, credential: &ProviderKeyCredential) -> Result<(), ProviderKeyStoreError>;
    fn remove(&self, provider: &str) -> Result<(), ProviderKeyStoreError>;

    fn all(&self) -> Result<Vec<ProviderKeyCredential>, ProviderKeyStoreError> {
        PROVIDERS
            .iter()
            .filter_map(|provider| match self.get(provider) {
                Ok(Some(credential)) => Some(Ok(credential)),
                Ok(None) => None,
                Err(error) => Some(Err(error)),
            })
            .collect()
    }
}

#[derive(Default)]
pub struct SystemProviderKeyStore;

#[cfg(test)]
impl ProviderKeyStore for SystemProviderKeyStore {
    fn get(&self, _provider: &str) -> Result<Option<ProviderKeyCredential>, ProviderKeyStoreError> {
        panic!("SystemProviderKeyStore is forbidden in tests: use MemoryProviderKeyStore");
    }

    fn set(&self, _credential: &ProviderKeyCredential) -> Result<(), ProviderKeyStoreError> {
        panic!("SystemProviderKeyStore is forbidden in tests: use MemoryProviderKeyStore");
    }

    fn remove(&self, _provider: &str) -> Result<(), ProviderKeyStoreError> {
        panic!("SystemProviderKeyStore is forbidden in tests: use MemoryProviderKeyStore");
    }
}

#[cfg(all(target_os = "macos", not(test)))]
impl ProviderKeyStore for SystemProviderKeyStore {
    fn get(&self, provider: &str) -> Result<Option<ProviderKeyCredential>, ProviderKeyStoreError> {
        let entry = keyring::Entry::new(KEYCHAIN_SERVICE, provider).map_err(|_| ProviderKeyStoreError::Unavailable)?;
        match entry.get_password() {
            Ok(value) => serde_json::from_str(&value).map(Some).map_err(|_| ProviderKeyStoreError::InvalidData),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err(ProviderKeyStoreError::Unavailable),
        }
    }

    fn set(&self, credential: &ProviderKeyCredential) -> Result<(), ProviderKeyStoreError> {
        if !is_known_provider(&credential.provider) {
            return Err(ProviderKeyStoreError::InvalidData);
        }
        let value = serde_json::to_string(credential).map_err(|_| ProviderKeyStoreError::InvalidData)?;
        keyring::Entry::new(KEYCHAIN_SERVICE, &credential.provider)
            .and_then(|entry| entry.set_password(&value))
            .map_err(|_| ProviderKeyStoreError::Unavailable)
    }

    fn remove(&self, provider: &str) -> Result<(), ProviderKeyStoreError> {
        let entry = keyring::Entry::new(KEYCHAIN_SERVICE, provider).map_err(|_| ProviderKeyStoreError::Unavailable)?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err(ProviderKeyStoreError::Unavailable),
        }
    }
}

#[cfg(all(not(target_os = "macos"), not(test)))]
impl ProviderKeyStore for SystemProviderKeyStore {
    fn get(&self, _provider: &str) -> Result<Option<ProviderKeyCredential>, ProviderKeyStoreError> {
        Err(ProviderKeyStoreError::Unavailable)
    }

    fn set(&self, _credential: &ProviderKeyCredential) -> Result<(), ProviderKeyStoreError> {
        Err(ProviderKeyStoreError::Unavailable)
    }

    fn remove(&self, _provider: &str) -> Result<(), ProviderKeyStoreError> {
        Err(ProviderKeyStoreError::Unavailable)
    }
}

#[cfg(test)]
#[derive(Default)]
pub struct MemoryProviderKeyStore {
    entries: Mutex<HashMap<String, ProviderKeyCredential>>,
}

#[cfg(test)]
impl ProviderKeyStore for MemoryProviderKeyStore {
    fn get(&self, provider: &str) -> Result<Option<ProviderKeyCredential>, ProviderKeyStoreError> {
        Ok(self.entries.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).get(provider).cloned())
    }

    fn set(&self, credential: &ProviderKeyCredential) -> Result<(), ProviderKeyStoreError> {
        if !is_known_provider(&credential.provider) {
            return Err(ProviderKeyStoreError::InvalidData);
        }
        self.entries
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(credential.provider.clone(), credential.clone());
        Ok(())
    }

    fn remove(&self, provider: &str) -> Result<(), ProviderKeyStoreError> {
        self.entries.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).remove(provider);
        Ok(())
    }
}

pub fn is_known_provider(provider: &str) -> bool {
    PROVIDERS.contains(&provider)
}

pub fn learner_safe_store_error() -> ApiError {
    ApiError::Server {
        code: "provider_key_store_unavailable".into(),
        message: "The provider key could not be saved in this Mac's Keychain. Try again.".into(),
    }
}

pub fn save_and_sync(
    store: &dyn ProviderKeyStore,
    credential: &ProviderKeyCredential,
) -> Result<Vec<ProviderKeyCredential>, ApiError> {
    let previous = store.get(&credential.provider).map_err(|_| learner_safe_store_error())?;
    if store.set(credential).is_err() {
        match previous.as_ref() {
            Some(previous) => {
                let _ = store.set(previous);
            }
            None => {
                let _ = store.remove(&credential.provider);
            }
        }
        return Err(learner_safe_store_error());
    }
    if store.get(&credential.provider).map_err(|_| learner_safe_store_error())?.as_ref() != Some(credential) {
        match previous.as_ref() {
            Some(previous) => {
                let _ = store.set(previous);
            }
            None => {
                let _ = store.remove(&credential.provider);
            }
        }
        return Err(learner_safe_store_error());
    }
    match store.all() {
        Ok(credentials) => Ok(credentials),
        Err(_) => {
            match previous.as_ref() {
                Some(previous) => {
                    let _ = store.set(previous);
                }
                None => {
                    let _ = store.remove(&credential.provider);
                }
            }
            Err(learner_safe_store_error())
        }
    }
}

pub fn remove_and_sync(
    store: &dyn ProviderKeyStore,
    provider: &str,
) -> Result<(Option<ProviderKeyCredential>, Vec<ProviderKeyCredential>), ApiError> {
    let previous = store.get(provider).map_err(|_| learner_safe_store_error())?;
    if store.remove(provider).is_err() {
        if let Some(previous) = previous.clone() {
            let _ = store.set(&previous);
        }
        return Err(learner_safe_store_error());
    }
    match store.get(provider) {
        Ok(None) => {}
        _ => {
            if let Some(previous) = previous.clone() {
                let _ = store.set(&previous);
            }
            return Err(learner_safe_store_error());
        }
    }
    let remaining = match store.all() {
        Ok(credentials) => credentials,
        Err(_) => {
            if let Some(previous) = previous.clone() {
                let _ = store.set(&previous);
            }
            return Err(learner_safe_store_error());
        }
    };
    Ok((previous, remaining))
}

pub async fn sync_from_keychain(
    client: &api::Client,
    session: &Session,
    launch_secret: &str,
    store: &dyn ProviderKeyStore,
) -> ApiResult<()> {
    let legacy = client.export_legacy_provider_keys(session, launch_secret).await?;
    let mut acknowledged = Vec::with_capacity(legacy.len());
    for credential in legacy {
        if !is_known_provider(&credential.provider) {
            return Err(ApiError::BadResponse);
        }
        match store.get(&credential.provider).map_err(|_| learner_safe_store_error())? {
            Some(existing) if existing == credential => {}
            Some(_) => return Err(learner_safe_store_error()),
            None => {
                store.set(&credential).map_err(|_| learner_safe_store_error())?;
                if store.get(&credential.provider).map_err(|_| learner_safe_store_error())?.as_ref()
                    != Some(&credential)
                {
                    return Err(learner_safe_store_error());
                }
            }
        }
        acknowledged.push(credential.provider);
    }
    if !acknowledged.is_empty() {
        client.complete_legacy_provider_key_migration(session, launch_secret, &acknowledged).await?;
    }
    let credentials = store.all().map_err(|_| learner_safe_store_error())?;
    client.replace_embedded_provider_keys(session, launch_secret, &credentials).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn credential(provider: &str, key: &str) -> ProviderKeyCredential {
        ProviderKeyCredential {
            provider: provider.into(),
            key: key.into(),
            label: Some("test account".into()),
            address: None,
            models: Vec::new(),
            added_at: "2026-11-21T12:00:00.000Z".into(),
        }
    }

    #[test]
    fn system_store_panics_before_keychain_access_in_tests() {
        let store = SystemProviderKeyStore;
        for probe in [
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| store.get("groq"))).is_err(),
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                store.set(&credential("groq", "test-only-key-value"))
            }))
            .is_err(),
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| store.remove("groq"))).is_err(),
        ] {
            assert!(probe, "system Keychain store must panic before IO in tests");
        }
        let memory = MemoryProviderKeyStore::default();
        assert!(memory.get("groq").unwrap().is_none());
    }

    #[test]
    fn keys_cross_only_the_provider_key_store_interface_and_removal_deletes_item() {
        let store = MemoryProviderKeyStore::default();
        let credentials = save_and_sync(&store, &credential("groq", "test-only-key-value")).unwrap();
        assert!(credentials == vec![credential("groq", "test-only-key-value")]);
        let (removed, remaining) = remove_and_sync(&store, "groq").unwrap();
        assert!(removed == Some(credential("groq", "test-only-key-value")));
        assert!(remaining.is_empty());
        assert!(store.get("groq").unwrap().is_none());
    }

    /// Keys saved by an earlier build are found under this name and read from
    /// this text. Changing either loses the keys of everyone who updates.
    #[test]
    #[cfg(target_os = "macos")]
    fn an_update_finds_the_keys_of_the_previous_build() {
        assert_eq!(KEYCHAIN_SERVICE, "com.gloss.desktop.provider-keys");
        let saved = r#"{"provider":"groq","key":"test-only-key-value","label":"test account","address":null,"models":[],"addedAt":"2026-11-21T12:00:00.000Z"}"#;
        assert!(
            serde_json::from_str::<ProviderKeyCredential>(saved).unwrap() == credential("groq", "test-only-key-value")
        );
    }
}
