//! Pure gate for the macOS system security surfaces gloss must never read.
//!
//! A surface is private only when a system security process is frontmost,
//! macOS secure keyboard input is on, or the focused element itself is a
//! secure text field. This module decides from plain data whether the native
//! layer may observe, probe or read at all. It has no AppKit or Accessibility
//! dependency, so every rule is testable and a denied surface can be proven
//! to call no reader. Unknown focus and unknown apps are not denials.

/// A process in front of the person, as the native layer sees it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProcessIdentity {
    pub process_name: String,
    pub bundle_id: Option<String>,
}

/// Why the native layer must keep its hands off the current surface.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Denial {
    /// A system password, authorization or lock-screen process is frontmost.
    SecurityProcess,
    /// macOS secure keyboard input is on, so a password field has the keys.
    SecureInput,
    /// The focused element itself is a password field.
    SecureFocus,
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

/// The one decision every native read, probe and dictation delivery
/// consults. The global rules (a security process and system secure input)
/// are checked before the focused metadata, so a password field never needs
/// its value to be requested. An unknown or absent app is not a denial.
pub fn decide(identity: Option<&ProcessIdentity>, secure_input: bool, secure_focus: impl FnOnce() -> bool) -> Gate {
    if identity.is_some_and(denies_identity) {
        return Gate::Denied(Denial::SecurityProcess);
    }
    if secure_input {
        return Gate::Denied(Denial::SecureInput);
    }
    if secure_focus() {
        return Gate::Denied(Denial::SecureFocus);
    }
    Gate::Allowed
}

/// A password field reports its role or secure subrole before `AXValue` is
/// requested. The check is exact: a role that merely contains "Secure" is a
/// different control. Classifying it here never reads the value.
pub fn is_secure_field(role: &str, subrole: Option<&str>) -> bool {
    role == "AXSecureTextField" || subrole == Some("AXSecureTextField")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn identity(process: &str, bundle: Option<&str>) -> ProcessIdentity {
        ProcessIdentity { process_name: process.to_owned(), bundle_id: bundle.map(str::to_owned) }
    }

    fn denial(gate: Gate) -> Denial {
        match gate {
            Gate::Denied(reason) => reason,
            Gate::Allowed => panic!("expected a denial"),
        }
    }

    fn allowed_app() -> ProcessIdentity {
        identity("TextEdit", Some("com.apple.TextEdit"))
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
            assert_eq!(denial(decide(Some(&process), false, || false)), Denial::SecurityProcess, "{name}");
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
            assert_eq!(denial(decide(Some(&process), false, || false)), Denial::SecurityProcess, "{bundle}");
        }
    }

    #[test]
    fn a_named_process_needs_no_bundle_to_be_denied() {
        assert!(denies_identity(&identity("coreautha", None)));
    }

    #[test]
    fn an_unknown_app_is_not_a_denial() {
        assert_eq!(decide(None, false, || false), Gate::Allowed);
        assert_eq!(denial(decide(None, false, || true)), Denial::SecureFocus);
    }

    #[test]
    fn secure_input_denies_even_an_allowed_app() {
        let allowed = allowed_app();
        assert_eq!(denial(decide(Some(&allowed), true, || false)), Denial::SecureInput);
        assert_eq!(denial(decide(None, true, || false)), Denial::SecureInput);
    }

    #[test]
    fn a_secure_focus_is_denied() {
        assert_eq!(denial(decide(Some(&allowed_app()), false, || true)), Denial::SecureFocus);
    }

    #[test]
    fn global_rules_skip_focused_metadata() {
        let process = identity("loginwindow", None);
        let focus = || panic!("protected surfaces never query Accessibility focus");
        assert_eq!(
            denial(decide(Some(&process), true, focus)),
            Denial::SecurityProcess,
            "a system security process wins over every other rule"
        );
        assert_eq!(denial(decide(Some(&allowed_app()), true, focus)), Denial::SecureInput);
    }

    #[test]
    fn an_allowed_app_passes() {
        assert_eq!(decide(Some(&allowed_app()), false, || false), Gate::Allowed);
    }

    #[test]
    fn only_the_exact_secure_role_or_subrole_counts() {
        assert!(is_secure_field("AXTextField", Some("AXSecureTextField")));
        assert!(is_secure_field("AXSecureTextField", None));
        assert!(!is_secure_field("AXTextField", None));
        assert!(!is_secure_field("AXTextArea", Some("AXStandardWindow")));
        assert!(!is_secure_field("AXSecureSlider", None), "a role merely containing Secure is not a password field");
        assert!(!is_secure_field("AXSecureTextFieldExtra", None), "the match is exact, not a prefix");
    }
}
