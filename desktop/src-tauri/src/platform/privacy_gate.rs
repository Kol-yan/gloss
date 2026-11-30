//! Pure gate for the macOS system security surfaces gloss must never read.
//!
//! The lock screen, the password prompt and the authorization prompt expose
//! text through Accessibility like ordinary apps. This module decides from
//! plain data whether the native layer may observe, probe or read at all. It
//! has no AppKit or Accessibility dependency, so every rule is testable and a
//! denied surface can be proven to call no reader.

/// A process in front of the person, as the native layer sees it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProcessIdentity {
    pub process_name: String,
    pub bundle_id: Option<String>,
}

/// The login session as CoreGraphics reports it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SessionState {
    pub locked: bool,
    pub on_console: bool,
    pub login_done: bool,
}

impl SessionState {
    /// Reads are allowed only in an unlocked, logged-in console session.
    pub fn allows_reads(self) -> bool {
        !self.locked && self.on_console && self.login_done
    }
}

/// Why the native layer must keep its hands off the current surface.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Denial {
    /// The login session is locked or its metadata is incomplete.
    LockedSession,
    /// A system password, authorization or lock-screen process is frontmost.
    SecurityProcess,
    /// The focused element itself is a password field.
    SecureFocus,
    /// No frontmost app could be confirmed, so nothing may be classified.
    UnverifiedSurface,
}

/// The gate's answer for one surface.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Gate {
    Allowed,
    Denied(Denial),
}

/// Process names of the lock screen and of the password and authorization
/// prompts. Matched case-insensitively, with a `.app` suffix stripped, with
/// the executable's path removed, and with the architecture suffix some
/// helper executables carry.
pub const DENIED_PROCESS_NAMES: &[&str] = &[
    "loginwindow",
    "securityagent",
    "securityagenthelper",
    "securityagenthelper-arm64",
    "securityagenthelper-x86_64",
    "coreautha",
    "authorizationpromptservice",
];

/// Bundle identifiers of the same surfaces, including the exact per-architecture
/// helper ids from the system Info.plists. Compared case-insensitively.
pub const DENIED_BUNDLE_IDS: &[&str] = &[
    "com.apple.loginwindow",
    "com.apple.securityagent",
    "com.apple.securityagenthelper",
    "com.apple.securityagenthelper.arm64",
    "com.apple.securityagenthelper.x86_64",
    "com.apple.localauthentication.uiagent",
    "com.apple.tcc.authorizationpromptservice",
];

/// Keys of the CoreGraphics session dictionary. Spelling follows the
/// installed SDK (`CGSession.h`): the login-done key carries one S
/// (`kCGSessionLoginDoneKey`). The double-S spelling is absent at runtime
/// and would fail every read closed.
pub const SESSION_LOCKED_KEY: &str = "CGSSessionScreenIsLocked";
pub const SESSION_ON_CONSOLE_KEY: &str = "kCGSSessionOnConsoleKey";
pub const SESSION_LOGIN_DONE_KEY: &str = "kCGSessionLoginDoneKey";

/// Lowercase a process name or bundle id first, then drop a `.app` suffix
/// and keep only the executable name of a path.
fn normalized(value: &str) -> String {
    let lowered = value.trim().to_ascii_lowercase();
    let without_suffix = lowered.strip_suffix(".app").unwrap_or(&lowered);
    without_suffix.rsplit('/').next().unwrap_or(without_suffix).to_owned()
}

/// Whether this process is one of the system security surfaces, by process
/// name or by bundle id. Neither field is read through Accessibility.
pub fn denies_identity(identity: &ProcessIdentity) -> bool {
    if denies_process_name(&identity.process_name) {
        return true;
    }
    identity.bundle_id.as_deref().is_some_and(|bundle| {
        let bundle = normalized(bundle);
        DENIED_BUNDLE_IDS.iter().any(|denied| *denied == bundle)
    })
}

/// Whether a program name alone is a system security surface, for call sites
/// that only see the frontmost name. A named process needs no bundle id.
pub fn denies_process_name(name: &str) -> bool {
    let process = normalized(name);
    DENIED_PROCESS_NAMES.iter().any(|denied| *denied == process)
}

/// Whether the session metadata allows any read. `None` means the dictionary
/// was missing or incomplete, which fails closed.
pub fn session_allows_reads(session: Option<SessionState>) -> bool {
    session.is_some_and(SessionState::allows_reads)
}

/// The one decision every native read and probe consults. The session and the
/// process identity are checked before a secure focus is classified, so a
/// password field never needs its value to be requested. A surface whose app
/// cannot be confirmed fails closed.
pub fn decide(session: Option<SessionState>, identity: Option<&ProcessIdentity>, secure_focus: bool) -> Gate {
    if !session_allows_reads(session) {
        return Gate::Denied(Denial::LockedSession);
    }
    let Some(identity) = identity else {
        return Gate::Denied(Denial::UnverifiedSurface);
    };
    if denies_identity(identity) {
        return Gate::Denied(Denial::SecurityProcess);
    }
    if secure_focus {
        return Gate::Denied(Denial::SecureFocus);
    }
    Gate::Allowed
}

/// A password field reports its role or secure subrole before `AXValue` is
/// requested. Classifying it here never reads the value.
pub fn is_secure_field(role: &str, subrole: Option<&str>) -> bool {
    role.contains("Secure") || subrole == Some("AXSecureTextField")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn identity(process: &str, bundle: Option<&str>) -> ProcessIdentity {
        ProcessIdentity { process_name: process.to_owned(), bundle_id: bundle.map(str::to_owned) }
    }

    fn unlocked() -> Option<SessionState> {
        Some(SessionState { locked: false, on_console: true, login_done: true })
    }

    fn denial(gate: Gate) -> Denial {
        match gate {
            Gate::Denied(reason) => reason,
            Gate::Allowed => panic!("expected a denial"),
        }
    }

    #[test]
    fn every_system_security_process_is_denied() {
        for name in [
            "loginwindow",
            "SecurityAgent",
            "SecurityAgentHelper",
            "SecurityAgentHelper-arm64",
            "SecurityAgentHelper-x86_64",
            "coreautha",
            "AuthorizationPromptService",
        ] {
            let process = identity(name, None);
            assert_eq!(denial(decide(unlocked(), Some(&process), false)), Denial::SecurityProcess, "{name}");
        }
    }

    #[test]
    fn process_names_ignore_case_suffix_and_path() {
        for name in ["LOGINWINDOW", "loginwindow.APP", "securityagent", "SecurityAgentHelper-arm64"] {
            assert!(denies_process_name(name), "{name}");
        }
        assert!(!denies_process_name("TextEdit"));
    }

    #[test]
    fn every_system_security_bundle_is_denied() {
        for bundle in [
            "com.apple.loginwindow",
            "com.apple.SecurityAgent",
            "com.apple.SecurityAgentHelper",
            "com.apple.SecurityAgentHelper.arm64",
            "com.apple.SecurityAgentHelper.x86_64",
            "com.apple.LocalAuthentication.UIAgent",
            "com.apple.tcc.AuthorizationPromptService",
        ] {
            let process = identity("SomeOtherApp", Some(bundle));
            assert_eq!(
                denial(decide(unlocked(), Some(&process), false)),
                Denial::SecurityProcess,
                "{bundle}"
            );
        }
    }

    #[test]
    fn a_named_process_needs_no_bundle_to_be_denied() {
        assert!(denies_identity(&identity("coreautha", None)));
    }

    #[test]
    fn a_missing_or_incomplete_session_denies_everything() {
        assert_eq!(denial(decide(None, None, false)), Denial::LockedSession);
        let allowed = identity("TextEdit", Some("com.apple.TextEdit"));
        let locked = Some(SessionState { locked: true, on_console: true, login_done: true });
        assert_eq!(denial(decide(locked, Some(&allowed), true)), Denial::LockedSession);
        let off_console = Some(SessionState { locked: false, on_console: false, login_done: true });
        assert_eq!(denial(decide(off_console, Some(&allowed), false)), Denial::LockedSession);
        let not_logged_in = Some(SessionState { locked: false, on_console: true, login_done: false });
        assert_eq!(denial(decide(not_logged_in, Some(&allowed), false)), Denial::LockedSession);
    }

    #[test]
    fn an_unconfirmed_app_fails_closed() {
        assert_eq!(denial(decide(unlocked(), None, false)), Denial::UnverifiedSurface);
        assert_eq!(denial(decide(unlocked(), None, true)), Denial::UnverifiedSurface);
    }

    #[test]
    fn a_secure_focus_is_denied() {
        let allowed = identity("TextEdit", Some("com.apple.TextEdit"));
        assert_eq!(denial(decide(unlocked(), Some(&allowed), true)), Denial::SecureFocus);
    }

    #[test]
    fn an_allowed_app_passes() {
        let allowed = identity("TextEdit", Some("com.apple.TextEdit"));
        assert_eq!(decide(unlocked(), Some(&allowed), false), Gate::Allowed);
    }

    #[test]
    fn session_dictionary_keys_match_the_installed_sdk_spelling() {
        assert_eq!(SESSION_LOCKED_KEY, "CGSSessionScreenIsLocked");
        assert_eq!(SESSION_ON_CONSOLE_KEY, "kCGSSessionOnConsoleKey");
        // The double-S spelling is absent at runtime and fails every read closed.
        assert_eq!(SESSION_LOGIN_DONE_KEY, "kCGSessionLoginDoneKey");
    }

    #[test]
    fn secure_roles_are_classified_without_reading_a_value() {
        assert!(is_secure_field("AXTextField", Some("AXSecureTextField")));
        assert!(is_secure_field("AXSecureTextField", None));
        assert!(!is_secure_field("AXTextField", None));
        assert!(!is_secure_field("AXTextArea", Some("AXStandardWindow")));
    }
}
