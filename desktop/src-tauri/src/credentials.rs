//! The session of the local learner lives in an atomically replaced,
//! owner-only file in the app config directory, separate for every server
//! address.

use std::collections::HashMap;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StoredSession {
    pub token: String,
    /// The cookie name the server issued (`glossy_session`, or
    /// `glossy_session_<port>` on a development server). Sessions saved before
    /// this field existed keep working with the production name.
    #[serde(default = "default_session_cookie_name")]
    pub cookie_name: String,
    /// True when this app created the session.
    pub owned: bool,
}

fn default_session_cookie_name() -> String {
    "glossy_session".to_owned()
}

/// Tokens issued by the server are 43 base64url characters
/// (`looksLikeToken` in `src/server/auth/tokens.ts`). Checking the shape keeps
/// anything else out of the Cookie header and the credential store.
pub fn looks_like_token(value: &str) -> bool {
    value.len() == 43 && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

pub struct Credentials {
    path: std::path::PathBuf,
    memory: Mutex<HashMap<String, StoredSession>>,
    store_unavailable: AtomicBool,
}

impl Credentials {
    pub fn new(dir: &std::path::Path) -> Self {
        #[cfg(test)]
        crate::settings::assert_test_store_isolated(dir);
        Self {
            // Installed apps already have a file of this name.
            path: dir.join("guest-sessions.json"),
            memory: Mutex::new(HashMap::new()),
            store_unavailable: AtomicBool::new(false),
        }
    }

    pub fn is_persistent(&self) -> bool {
        !self.store_unavailable.load(Ordering::Relaxed)
    }

    pub fn load(&self, origin: &str) -> Option<StoredSession> {
        let mut memory = self.memory.lock().ok()?;
        if let Some(session) = memory.get(origin) {
            return Some(session.clone());
        }
        let mut sessions = self.read_file();
        if !sessions.contains_key(origin) {
            sessions.insert(origin.to_owned(), None);
            if self.write_file(&sessions).is_err() {
                self.store_unavailable.store(true, Ordering::Relaxed);
            }
        }
        let session = sessions.get(origin)?.clone().filter(valid_session)?;
        memory.insert(origin.to_owned(), session.clone());
        Some(session)
    }

    pub fn save(&self, origin: &str, session: &StoredSession) {
        if !valid_session(session) {
            return;
        }
        let Ok(mut memory) = self.memory.lock() else { return };
        memory.insert(origin.to_owned(), session.clone());
        let mut sessions = self.read_file();
        sessions.insert(origin.to_owned(), Some(session.clone()));
        self.persist(&sessions);
    }

    pub fn delete(&self, origin: &str) {
        let Ok(mut memory) = self.memory.lock() else { return };
        memory.remove(origin);
        let mut sessions = self.read_file();
        // An empty entry stays: this address had a session.
        sessions.insert(origin.to_owned(), None);
        self.persist(&sessions);
    }

    fn read_file(&self) -> HashMap<String, Option<StoredSession>> {
        #[cfg(test)]
        crate::settings::assert_test_store_isolated(&self.path);
        std::fs::read(&self.path).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default()
    }

    fn persist(&self, sessions: &HashMap<String, Option<StoredSession>>) {
        let failed = self.write_file(sessions).is_err();
        self.store_unavailable.store(failed, Ordering::Relaxed);
        if failed {
            log::warn!("session file unavailable; keeping the session in memory");
        }
    }

    fn write_file(&self, sessions: &HashMap<String, Option<StoredSession>>) -> std::io::Result<()> {
        use std::io::Write;
        #[cfg(test)]
        crate::settings::assert_test_store_isolated(&self.path);
        let dir = self.path.parent().expect("session file has a config directory");
        std::fs::create_dir_all(dir)?;
        // A unique, exclusively created sibling prevents following a preexisting
        // symlink and preserves atomic replacement on the same filesystem.
        let temporary = dir.join(format!(".session-{}", uuid::Uuid::new_v4()));
        #[cfg(test)]
        crate::settings::assert_test_store_isolated(&temporary);
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let result = (|| {
            let mut file = options.open(&temporary)?;
            file.write_all(&serde_json::to_vec(sessions)?)?;
            file.sync_all()?;
            std::fs::rename(&temporary, &self.path)
        })();
        if result.is_err() {
            let _ = std::fs::remove_file(&temporary);
        }
        result
    }
}

fn valid_session(session: &StoredSession) -> bool {
    looks_like_token(&session.token)
        && !session.cookie_name.is_empty()
        && session.cookie_name.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn persists_private_origin_scoped_sessions_and_keeps_an_empty_entry_after_sign_out() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::path::PathBuf::from("/tmp").join(format!("gloss-session-test-{}", uuid::Uuid::new_v4()));
        crate::settings::assert_test_store_isolated(&dir);
        let origin = "https://gloss.example";
        let store = Credentials::new(&dir);
        let session = StoredSession {
            token: ["abcdefghijklmnopqrstuvwxyz", "ABCDEFGHIJ0123-_Q"].concat(),
            cookie_name: "glossy_session".into(),
            owned: true,
        };
        store.save(origin, &session);
        assert_eq!(std::fs::metadata(&store.path).unwrap().permissions().mode() & 0o777, 0o600);
        let restarted = Credentials::new(&dir);
        assert_eq!(restarted.load(origin), Some(session));
        restarted.delete(origin);
        assert_eq!(Credentials::new(&dir).load(origin), None);
        assert!(restarted.read_file().contains_key(origin));
        assert_eq!(restarted.read_file().len(), 1);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn guard_rechecks_session_file_symlinks_before_loading() {
        let root = std::env::temp_dir().join(format!("gloss-session-file-link-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let store = Credentials::new(&root);
        std::os::unix::fs::symlink("/", root.join("guest-sessions.json")).unwrap();
        let result = std::panic::catch_unwind(|| store.load("https://gloss.example"));
        std::fs::remove_dir_all(root).unwrap();
        assert!(result.is_err(), "the file guard must run before reading a symlink target");
    }

    #[test]
    fn guard_rejects_real_and_traversal_credential_paths_before_io() {
        // Constructors only assign the path, so these probes touch nothing.
        for forbidden in [
            std::path::PathBuf::from("/gloss-test-outside-temp-store"),
            std::path::PathBuf::from("/gloss-test-outside-temp-store").join("sessions"),
            std::env::temp_dir().join("..").join("gloss-test-outside-temp-store"),
        ] {
            let result = std::panic::catch_unwind(|| Credentials::new(&forbidden));
            assert!(result.is_err(), "constructor guard must fail before IO");
        }
        let dir = std::env::temp_dir().join(format!("gloss-session-guard-{}", uuid::Uuid::new_v4()));
        crate::settings::assert_test_store_isolated(&dir);
        let _ = Credentials::new(&dir);
    }

    #[test]
    fn rejects_tokens_and_cookie_names_that_could_inject_headers() {
        let session = StoredSession {
            token: ["abcdefghijklmnopqrstuvwxyz", "ABCDEFGHIJ0123-_Q"].concat(),
            cookie_name: "glossy_session; other=x".into(),
            owned: true,
        };
        assert!(!valid_session(&session));
    }

    #[test]
    fn reads_older_sessions_without_a_cookie_name() {
        let old = r#"{"token":"abcdefghijklmnopqrstuvwxyzABCDEFGHIJ0123-_Q","owned":true}"#;
        let session: StoredSession = serde_json::from_str(old).unwrap();
        assert_eq!(session.cookie_name, "glossy_session");
        assert!(session.owned);

        let port_session = StoredSession { cookie_name: "glossy_session_3000".into(), ..session };
        let stored = serde_json::to_string(&port_session).unwrap();
        let read_back: StoredSession = serde_json::from_str(&stored).unwrap();
        assert_eq!(read_back.cookie_name, "glossy_session_3000");
    }

    #[test]
    fn checks_the_server_token_shape() {
        assert!(looks_like_token("abcdefghijklmnopqrstuvwxyzABCDEFGHIJ0123-_Q"));
        assert!(!looks_like_token("too-short"));
        assert!(!looks_like_token("abcdefghijklmnopqrstuvwxyzABCDEFGHIJ0123-_Q="));
        assert!(!looks_like_token("abcdefghijklmnopqrstuvwxyzABCDEFGHIJ0123-;Q"));
    }
}
