//! A problem that lasts until it is fixed: a provider key the provider does
//! not accept, a missing key, or gloss's own server not answering. The card,
//! the suggestion window, the badge and the menu bar icon all read this one
//! record, so they say the same thing and clear together. A provider pause
//! has its own deadline and is not stored here.

use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

use crate::api::ApiError;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    KeyRejected,
    KeyMissing,
    Offline,
}

impl Kind {
    fn as_str(self) -> &'static str {
        match self {
            Kind::KeyRejected => "key_rejected",
            Kind::KeyMissing => "key_missing",
            Kind::Offline => "offline",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Problem {
    pub kind: Kind,
    /// The provider's display name when the server named it.
    pub provider: Option<String>,
}

static CURRENT: Mutex<Option<Problem>> = Mutex::new(None);
static DOT: AtomicBool = AtomicBool::new(false);

/// The server names the provider in the error message only for a rejected
/// key (`api.rs` moves it there); anything longer than a short name is the
/// standard sentence and is ignored.
fn provider_name(message: &str) -> Option<String> {
    let name = message.split_whitespace().collect::<Vec<_>>().join(" ");
    (!name.is_empty() && name.len() <= 24 && name.split(' ').count() <= 2).then_some(name)
}

/// What an error means for the person, or None when it is not a lasting
/// problem (a pause, a quota, a bad answer).
pub fn classify(error: &ApiError) -> Option<Problem> {
    match error {
        ApiError::Network => Some(Problem { kind: Kind::Offline, provider: None }),
        ApiError::Server { code, message } if code == "provider_key_rejected" => {
            Some(Problem { kind: Kind::KeyRejected, provider: provider_name(message) })
        }
        ApiError::Server { code, .. } if code == "provider_key_missing" => {
            Some(Problem { kind: Kind::KeyMissing, provider: None })
        }
        _ => None,
    }
}

fn lock() -> std::sync::MutexGuard<'static, Option<Problem>> {
    CURRENT.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Records the problem behind a failed check; any other error leaves the
/// record alone. Returns true when it changed.
pub fn note(error: &ApiError) -> bool {
    let Some(next) = classify(error) else { return false };
    let mut current = lock();
    let changed = current.as_ref() != Some(&next);
    *current = Some(next);
    changed
}

/// A check succeeded: the problem is gone. Returns true when it changed.
pub fn clear() -> bool {
    lock().take().is_some()
}

pub fn active() -> bool {
    lock().is_some()
}

/// The view-model field the card and window read: null or {kind, provider}.
pub fn json() -> serde_json::Value {
    match lock().as_ref() {
        Some(problem) => serde_json::json!({ "kind": problem.kind.as_str(), "provider": problem.provider }),
        None => serde_json::Value::Null,
    }
}

pub fn dot() -> bool {
    DOT.load(Ordering::SeqCst)
}

/// Remembers whether the dot is shown. Returns true when the state changed,
/// so the badge and the menu bar icon are only touched on a change.
pub fn set_dot(on: bool) -> bool {
    DOT.swap(on, Ordering::SeqCst) != on
}

#[cfg(test)]
mod tests {
    use super::*;

    fn server(code: &str, message: &str) -> ApiError {
        ApiError::Server { code: code.into(), message: message.into() }
    }

    #[test]
    fn classifies_only_lasting_problems() {
        assert_eq!(classify(&ApiError::Network).map(|p| p.kind), Some(Kind::Offline));
        assert_eq!(classify(&server("provider_key_missing", "x")).map(|p| p.kind), Some(Kind::KeyMissing));
        assert_eq!(classify(&server("quota_exceeded", "x")), None);
        assert_eq!(classify(&ApiError::BadResponse), None);
        assert_eq!(classify(&ApiError::ProviderPaused { retry_at_ms: 5, fallback_configured: None }), None);
    }

    #[test]
    fn a_rejected_key_names_the_provider_only_when_the_name_is_short() {
        let named = classify(&server("provider_key_rejected", "Groq")).unwrap();
        assert_eq!(named.provider.as_deref(), Some("Groq"));
        let plain =
            classify(&server("provider_key_rejected", "Check the provider key in gloss Settings, Providers.")).unwrap();
        assert_eq!(plain.provider, None);
    }

    #[test]
    fn the_view_model_carries_kind_and_provider_and_clears() {
        let _ = clear();
        assert!(note(&server("provider_key_rejected", "Groq")));
        assert_eq!(json()["kind"], "key_rejected");
        assert_eq!(json()["provider"], "Groq");
        assert!(!note(&server("provider_key_rejected", "Groq")), "same problem is not a change");
        assert!(clear());
        assert!(json().is_null());
        assert!(!active());
    }

    #[test]
    fn the_dot_reports_only_changes() {
        let _ = set_dot(false);
        assert!(set_dot(true));
        assert!(!set_dot(true));
        assert!(set_dot(false));
    }
}
