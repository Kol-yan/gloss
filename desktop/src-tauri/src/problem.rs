//! Why the last check did not finish: a provider key the provider does not
//! accept, a missing key or model, gloss's own server not answering, a version
//! that no longer fits, or an answer that never came. It lasts until a check
//! succeeds, so an unchecked text is never shown as a good one. The card,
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
    NoModel,
    /// The model on this Mac cannot answer, for example its disk is away.
    MacModel,
    Offline,
    CheckFailed,
    /// The check on this Mac itself failed; no AI was asked, so the shared
    /// "check_failed" line (which speaks of an AI check) must not carry it.
    LocalFailed,
    UpdateApp,
    UpdateServer,
}

impl Kind {
    fn as_str(self) -> &'static str {
        match self {
            Kind::KeyRejected => "key_rejected",
            Kind::KeyMissing => "key_missing",
            Kind::NoModel => "no_model",
            Kind::MacModel => "mac_model",
            Kind::Offline => "offline",
            Kind::CheckFailed => "check_failed",
            Kind::LocalFailed => "local_failed",
            Kind::UpdateApp | Kind::UpdateServer => "update",
        }
    }

    /// AI without a key is a choice, and the checks on this Mac go on, so it is
    /// said in the window only.
    fn needs_dot(self) -> bool {
        self != Kind::KeyMissing
    }

    /// Which side is too old, for the shared "update" status line.
    fn target(self) -> Option<&'static str> {
        match self {
            Kind::UpdateApp => Some("update_app"),
            Kind::UpdateServer => Some("update_server"),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Problem {
    pub kind: Kind,
    /// The provider's display name when the server named it.
    pub provider: Option<String>,
    /// The server's own sentence, kept only for a model on this Mac.
    pub reason: Option<String>,
}

static CURRENT: Mutex<Option<Problem>> = Mutex::new(None);
/// The check on this Mac did not run. Kept apart from the record above: an
/// answer from the model does not repair it, and it clears by itself once the
/// check works again.
#[cfg(not(test))]
static LOCAL_FAILED: AtomicBool = AtomicBool::new(false);
// Tests run in parallel; each thread has its own.
#[cfg(test)]
thread_local! {
    static LOCAL_FAILED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}
static DOT: AtomicBool = AtomicBool::new(false);

/// The server names the provider in the error message only for a rejected
/// key (`api.rs` moves it there); anything longer than a short name is the
/// standard sentence and is ignored.
fn provider_name(message: &str) -> Option<String> {
    let name = message.split_whitespace().collect::<Vec<_>>().join(" ");
    (!name.is_empty() && name.len() <= 24 && name.split(' ').count() <= 2).then_some(name)
}

/// What an error means for the person, or None when nothing went wrong: a
/// provider pause has its own notice, forgotten texts and a private field are
/// the person's own choice, and so is AI switched off.
pub fn classify(error: &ApiError) -> Option<Problem> {
    let kind = match error {
        // No session means the app's own engine did not answer.
        ApiError::Network | ApiError::Unauthorized => Kind::Offline,
        ApiError::ProviderPaused { .. } | ApiError::TextsForgotten { .. } => return None,
        ApiError::Server { code, message } => match code.as_str() {
            "writing_paused" | "ai_disabled" => return None,
            "provider_key_rejected" => {
                return Some(Problem { kind: Kind::KeyRejected, provider: provider_name(message), reason: None });
            }
            "provider_key_missing" => Kind::KeyMissing,
            "model_not_selected" => Kind::NoModel,
            "builtin_model_unavailable" => {
                return Some(Problem { kind: Kind::MacModel, provider: None, reason: Some(message.clone()) });
            }
            _ => Kind::CheckFailed,
        },
        _ => Kind::CheckFailed,
    };
    Some(Problem { kind, provider: None, reason: None })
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

/// The version check: `notice` is one of the two update sentences of
/// `compat.rs`, or None when the app and its server fit again.
pub fn note_update(notice: Option<&str>) {
    let mut current = lock();
    if let Some(notice) = notice {
        let kind = if notice == crate::compat::UPDATE_SERVER_NOTICE { Kind::UpdateServer } else { Kind::UpdateApp };
        *current = Some(Problem { kind, provider: None, reason: None });
    } else if current.as_ref().is_some_and(|problem| problem.kind.target().is_some()) {
        *current = None;
    }
}

/// The server answered, though no model was asked: only "offline" is over.
pub fn clear_offline() {
    let mut current = lock();
    if current.as_ref().is_some_and(|problem| problem.kind == Kind::Offline) {
        *current = None;
    }
}

/// A check succeeded: the problem is gone. Returns true when it changed.
pub fn clear() -> bool {
    lock().take().is_some()
}

pub fn active() -> bool {
    lock().is_some() || local_failed()
}

/// Whether the badge and the menu bar icon carry the dot.
pub fn needs_dot() -> bool {
    lock().as_ref().is_some_and(|problem| problem.kind.needs_dot()) || local_failed()
}

fn local_failed() -> bool {
    #[cfg(not(test))]
    return LOCAL_FAILED.load(Ordering::SeqCst);
    #[cfg(test)]
    LOCAL_FAILED.get()
}

/// The check on this Mac failed after new attempts, or works again. Returns
/// true when that changed.
pub fn set_local_failed(failed: bool) -> bool {
    #[cfg(not(test))]
    return LOCAL_FAILED.swap(failed, Ordering::SeqCst) != failed;
    #[cfg(test)]
    (LOCAL_FAILED.replace(failed) != failed)
}

/// The view-model field the card and window read: null or {kind, provider,
/// target, reason}.
pub fn json() -> serde_json::Value {
    match lock().as_ref() {
        Some(problem) => serde_json::json!({
            "kind": problem.kind.as_str(), "provider": problem.provider, "target": problem.kind.target(),
            "reason": problem.reason,
        }),
        None if local_failed() => serde_json::json!({
            "kind": Kind::LocalFailed.as_str(), "provider": null, "target": null, "reason": null,
        }),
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
    fn classifies_every_check_that_did_not_finish() {
        assert_eq!(classify(&ApiError::Network).map(|p| p.kind), Some(Kind::Offline));
        assert_eq!(classify(&server("provider_key_missing", "x")).map(|p| p.kind), Some(Kind::KeyMissing));
        assert_eq!(classify(&ApiError::Unauthorized).map(|p| p.kind), Some(Kind::Offline));
        assert_eq!(classify(&server("model_not_selected", "x")).map(|p| p.kind), Some(Kind::NoModel));
        assert_eq!(classify(&server("internal", "x")).map(|p| p.kind), Some(Kind::CheckFailed));
        assert_eq!(classify(&ApiError::BadResponse).map(|p| p.kind), Some(Kind::CheckFailed));
        assert_eq!(classify(&server("writing_paused", "x")), None);
        assert_eq!(classify(&server("ai_disabled", "x")), None);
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
    fn a_model_on_this_mac_says_why_it_cannot_answer() {
        let away = classify(&server("builtin_model_unavailable", "Disk is not connected.")).unwrap();
        assert_eq!(away.kind, Kind::MacModel);
        assert_eq!(away.reason.as_deref(), Some("Disk is not connected."));
        assert!(away.kind.needs_dot());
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

        note_update(Some(crate::compat::UPDATE_SERVER_NOTICE));
        assert_eq!(json()["kind"], "update");
        assert_eq!(json()["target"], "update_server");
        note_update(Some(crate::compat::UPDATE_APP_NOTICE));
        assert_eq!(json()["target"], "update_app");
        clear_offline();
        assert!(active(), "an answer from memory does not fix a version");
        note_update(None);
        assert!(!active());

        assert!(note(&ApiError::Network));
        note_update(None);
        assert!(active(), "fitting versions say nothing about the connection");
        clear_offline();
        assert!(!active());
    }

    #[test]
    fn a_failed_local_check_shows_until_it_works_again() {
        let _ = clear();
        assert!(set_local_failed(true));
        assert!(!set_local_failed(true), "the same state is no change");
        assert!(active());
        assert_eq!(json()["kind"], "local_failed", "a device failure is not dressed as an AI failure");
        assert!(set_local_failed(false));
        assert!(!local_failed());
    }

    #[test]
    fn only_a_missing_key_has_no_dot() {
        assert!(!Kind::KeyMissing.needs_dot());
        for kind in
            [Kind::KeyRejected, Kind::NoModel, Kind::Offline, Kind::CheckFailed, Kind::LocalFailed, Kind::UpdateApp]
        {
            assert!(kind.needs_dot(), "{kind:?}");
        }
    }

    #[test]
    fn the_dot_reports_only_changes() {
        let _ = set_dot(false);
        assert!(set_dot(true));
        assert!(!set_dot(true));
        assert!(set_dot(false));
    }
}
