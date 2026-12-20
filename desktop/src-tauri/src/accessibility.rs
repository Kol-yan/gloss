//! Coordinates the native features that depend on Accessibility permission.

use std::sync::Arc;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PermissionState {
    Granted,
    Missing,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PermissionChange {
    InitialGranted,
    InitialMissing,
    Granted,
    Revoked,
    Unchanged,
}

pub const ACCESSIBILITY_NOTICE_TITLE: &str = "Accessibility is off";
pub const ACCESSIBILITY_NOTICE_DETAIL: &str =
    "Allow gloss to control your computer for checks and the dictation key, then try again.";

/// Runtime operations are injected so permission transitions can be tested
/// without querying macOS or installing native monitors.
pub trait PermissionBackend: Send + Sync {
    fn permission(&self) -> PermissionState;
    fn start_key_monitor(&self);
    fn stop_key_monitor(&self);
    fn start_field_watcher(&self);
    fn stop_field_watcher(&self);
    fn permission_granted(&self);
    fn permission_revoked(&self);
    fn request_accessibility_prompt(&self);
}

pub struct PermissionMonitor<B> {
    backend: Arc<B>,
    last: Option<PermissionState>,
}

impl<B: PermissionBackend> PermissionMonitor<B> {
    pub fn new(backend: Arc<B>) -> Self {
        Self { backend, last: None }
    }

    pub fn refresh(&mut self) -> PermissionChange {
        let current = self.backend.permission();
        let change = match (self.last, current) {
            (None, PermissionState::Granted) => PermissionChange::InitialGranted,
            (None, PermissionState::Missing) => PermissionChange::InitialMissing,
            (Some(PermissionState::Missing), PermissionState::Granted) => PermissionChange::Granted,
            (Some(PermissionState::Granted), PermissionState::Missing) => PermissionChange::Revoked,
            (Some(previous), next) if previous == next => PermissionChange::Unchanged,
            _ => PermissionChange::Unchanged,
        };
        self.last = Some(current);

        match change {
            PermissionChange::InitialGranted | PermissionChange::Granted => {
                self.backend.start_key_monitor();
                self.backend.start_field_watcher();
                self.backend.permission_granted();
            }
            PermissionChange::InitialMissing => {
                self.backend.stop_key_monitor();
                self.backend.stop_field_watcher();
            }
            PermissionChange::Revoked => {
                self.backend.stop_key_monitor();
                self.backend.stop_field_watcher();
                self.backend.permission_revoked();
            }
            PermissionChange::Unchanged => {}
        }
        change
    }
}

/// Requests the system permission alert during the first-launch flow only.
pub fn prompt_on_first_launch(backend: &dyn PermissionBackend, first_launch: bool) {
    if first_launch && backend.permission() == PermissionState::Missing {
        backend.request_accessibility_prompt();
    }
}

/// Maps the platform permission onto the monitor's permission state.
pub fn permission_state(permission: crate::platform::Permission) -> PermissionState {
    match permission {
        crate::platform::Permission::Granted => PermissionState::Granted,
        crate::platform::Permission::Missing | crate::platform::Permission::NotRequired => PermissionState::Missing,
    }
}

/// Handles the Settings "Accessibility" button and the panel's
/// GrantAccessibility action. When the permission is missing, this first
/// shows the system prompt (`AXIsProcessTrustedWithOptions` with the prompt
/// option), so macOS adds the app to the Accessibility list itself, and then
/// also opens the Accessibility settings pane: the prompt alone can be
/// silently suppressed for an app that is already listed but off, which left
/// the Settings button apparently doing nothing. The return value is whether
/// the pane opened, so callers can show a fallback when it did not.
pub fn open_accessibility_settings(
    permission: PermissionState,
    prompt: impl FnOnce(),
    open: impl FnOnce() -> bool,
) -> bool {
    if permission == PermissionState::Missing {
        prompt();
    }
    open()
}

pub const ACCESSIBILITY_SETTINGS_OPEN_ERROR: &str =
    "System Settings could not be opened. Open macOS Settings > Privacy & Security > Accessibility and allow gloss.";

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct FakePlatform {
        permission: Mutex<PermissionState>,
        key_starts: AtomicUsize,
        key_stops: AtomicUsize,
        watcher_starts: AtomicUsize,
        watcher_stops: AtomicUsize,
        grants: AtomicUsize,
        revocations: AtomicUsize,
        prompts: AtomicUsize,
        settings_opens: AtomicUsize,
    }

    impl FakePlatform {
        fn new(permission: PermissionState) -> Arc<Self> {
            Arc::new(Self {
                permission: Mutex::new(permission),
                key_starts: AtomicUsize::new(0),
                key_stops: AtomicUsize::new(0),
                watcher_starts: AtomicUsize::new(0),
                watcher_stops: AtomicUsize::new(0),
                grants: AtomicUsize::new(0),
                revocations: AtomicUsize::new(0),
                prompts: AtomicUsize::new(0),
                settings_opens: AtomicUsize::new(0),
            })
        }

        fn set_permission(&self, permission: PermissionState) {
            *self.permission.lock().unwrap() = permission;
        }

        fn count(counter: &AtomicUsize) -> usize {
            counter.load(Ordering::SeqCst)
        }
    }

    impl PermissionBackend for FakePlatform {
        fn permission(&self) -> PermissionState {
            *self.permission.lock().unwrap()
        }

        fn start_key_monitor(&self) {
            self.key_starts.fetch_add(1, Ordering::SeqCst);
        }

        fn stop_key_monitor(&self) {
            self.key_stops.fetch_add(1, Ordering::SeqCst);
        }

        fn start_field_watcher(&self) {
            self.watcher_starts.fetch_add(1, Ordering::SeqCst);
        }

        fn stop_field_watcher(&self) {
            self.watcher_stops.fetch_add(1, Ordering::SeqCst);
        }

        fn permission_granted(&self) {
            self.grants.fetch_add(1, Ordering::SeqCst);
        }

        fn permission_revoked(&self) {
            self.revocations.fetch_add(1, Ordering::SeqCst);
        }

        fn request_accessibility_prompt(&self) {
            self.prompts.fetch_add(1, Ordering::SeqCst);
        }
    }

    #[test]
    fn steady_granted_permission_logs_and_restarts_only_once() {
        let fake = FakePlatform::new(PermissionState::Granted);
        let mut monitor = PermissionMonitor::new(fake.clone());
        assert_eq!(monitor.refresh(), PermissionChange::InitialGranted);
        assert_eq!(monitor.refresh(), PermissionChange::Unchanged);
        assert_eq!(monitor.refresh(), PermissionChange::Unchanged);
        assert_eq!(FakePlatform::count(&fake.grants), 1);
        assert_eq!(FakePlatform::count(&fake.key_starts), 1);
    }

    #[test]
    fn p1_grant_restarts_both_accessibility_monitors() {
        let fake = FakePlatform::new(PermissionState::Missing);
        let mut monitor = PermissionMonitor::new(fake.clone());
        assert_eq!(monitor.refresh(), PermissionChange::InitialMissing);

        fake.set_permission(PermissionState::Granted);
        assert_eq!(monitor.refresh(), PermissionChange::Granted);
        assert_eq!(FakePlatform::count(&fake.key_starts), 1);
        assert_eq!(FakePlatform::count(&fake.watcher_starts), 1);
        assert_eq!(FakePlatform::count(&fake.grants), 1);
    }

    #[test]
    fn p2_revocation_stops_monitors_and_notifies_once() {
        let fake = FakePlatform::new(PermissionState::Granted);
        let mut monitor = PermissionMonitor::new(fake.clone());
        assert_eq!(monitor.refresh(), PermissionChange::InitialGranted);

        fake.set_permission(PermissionState::Missing);
        assert_eq!(monitor.refresh(), PermissionChange::Revoked);
        assert_eq!(FakePlatform::count(&fake.key_stops), 1);
        assert_eq!(FakePlatform::count(&fake.watcher_stops), 1);
        assert_eq!(FakePlatform::count(&fake.revocations), 1);
        assert_eq!(monitor.refresh(), PermissionChange::Unchanged);
        assert_eq!(FakePlatform::count(&fake.revocations), 1);
    }

    impl crate::platform::Platform for FakePlatform {
        fn focused_app(&self) -> Option<crate::platform::FocusedApp> {
            None
        }

        fn is_own_app(&self, _: crate::platform::FocusedApp) -> bool {
            false
        }

        fn activate(&self, _: crate::platform::FocusedApp) -> bool {
            false
        }

        fn selected_text(&self) -> Option<String> {
            None
        }

        fn wait_for_modifier_release(&self) {}

        fn send_edit_key(&self, _: crate::platform::EditKey) -> Result<(), crate::platform::PlatformError> {
            panic!("must not synthesize input")
        }

        fn clipboard(&self) -> Result<Box<dyn crate::platform::Clipboard>, crate::platform::PlatformError> {
            panic!("must not touch clipboard")
        }

        fn accessibility(&self) -> crate::platform::Permission {
            match self.permission() {
                PermissionState::Granted => crate::platform::Permission::Granted,
                PermissionState::Missing => crate::platform::Permission::Missing,
            }
        }

        fn request_accessibility(&self) {
            self.prompts.fetch_add(1, Ordering::SeqCst);
        }

        fn open_privacy_settings(&self, _: crate::platform::PrivacyPane) -> bool {
            self.settings_opens.fetch_add(1, Ordering::SeqCst);
            true
        }
    }

    fn handler_test_state(fake: Arc<FakePlatform>) -> (crate::state::AppState, std::path::PathBuf) {
        let directory = std::env::temp_dir().join(format!("gloss-p3-settings-{}", uuid::Uuid::new_v4()));
        let mut state = crate::state::AppState::new(crate::settings::SettingsStore::new(&directory));
        state.platform = fake;
        (state, directory)
    }

    fn invoke_handler_command(
        command: &str,
        body: tauri::ipc::InvokeBody,
        state: crate::state::AppState,
    ) -> Result<tauri::ipc::InvokeResponseBody, serde_json::Value> {
        // The mock context carries no ACL; allow exactly the two commands
        // under test the same way a capability would in production.
        let mut context = tauri::test::mock_context(tauri::test::noop_assets());
        let remote_url: tauri::utils::acl::RemoteUrlPattern =
            "http://tauri.localhost".parse().expect("test origin parses");
        for command in ["open_accessibility_settings", "panel_action"] {
            context.runtime_authority_mut().__allow_command(command.into(), tauri::utils::acl::ExecutionContext::Local);
            context.runtime_authority_mut().__allow_command(
                command.into(),
                tauri::utils::acl::ExecutionContext::Remote { url: remote_url.clone() },
            );
        }
        let app = tauri::test::mock_builder()
            .manage(state)
            .invoke_handler(tauri::generate_handler![
                crate::commands::open_accessibility_settings,
                crate::commands::panel_action,
            ])
            .build(context)
            .unwrap();
        let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default()).build().unwrap();
        tauri::test::get_ipc_response(
            &webview,
            tauri::webview::InvokeRequest {
                cmd: command.into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: "http://tauri.localhost".parse().unwrap(),
                body,
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.to_string(),
            },
        )
    }
    #[test]
    fn p3_missing_permission_shows_exactly_one_system_prompt() {
        // Production Settings command through the real Tauri IPC dispatch.
        let fake = FakePlatform::new(PermissionState::Missing);
        let (state, directory) = handler_test_state(fake.clone());
        let settings_response =
            invoke_handler_command("open_accessibility_settings", tauri::ipc::InvokeBody::default(), state);
        let settings_counts = (FakePlatform::count(&fake.settings_opens), FakePlatform::count(&fake.prompts));
        let _ = std::fs::remove_dir_all(&directory);

        // Production check-panel GrantAccessibility through the real Tauri
        // IPC dispatch (`panel_action` -> `run_action`).
        let fake = FakePlatform::new(PermissionState::Missing);
        let (state, directory) = handler_test_state(fake.clone());
        let panel_response = invoke_handler_command(
            "panel_action",
            tauri::ipc::InvokeBody::Json(serde_json::json!({ "action": "grantAccessibility" })),
            state,
        );
        let panel_counts = (FakePlatform::count(&fake.settings_opens), FakePlatform::count(&fake.prompts));
        let _ = std::fs::remove_dir_all(&directory);

        assert!(
            settings_response.is_ok() && panel_response.is_ok(),
            "production Accessibility handlers failed: settings={settings_response:?}, panel={panel_response:?}"
        );
        assert_eq!((settings_counts, panel_counts), ((1, 1), (1, 1)));

        let fake = FakePlatform::new(PermissionState::Missing);
        prompt_on_first_launch(fake.as_ref(), true);
        assert_eq!(FakePlatform::count(&fake.prompts), 1);
        prompt_on_first_launch(fake.as_ref(), false);
        assert_eq!(FakePlatform::count(&fake.prompts), 1);
    }

    #[test]
    fn p4_granted_permission_opens_settings_without_prompting() {
        // Production Settings command through the real Tauri IPC dispatch.
        let fake = FakePlatform::new(PermissionState::Granted);
        let (state, directory) = handler_test_state(fake.clone());
        let settings_response =
            invoke_handler_command("open_accessibility_settings", tauri::ipc::InvokeBody::default(), state);
        let settings_counts = (FakePlatform::count(&fake.settings_opens), FakePlatform::count(&fake.prompts));
        let _ = std::fs::remove_dir_all(&directory);

        // Production check-panel GrantAccessibility through the real Tauri
        // IPC dispatch (`panel_action` -> `run_action`).
        let fake = FakePlatform::new(PermissionState::Granted);
        let (state, directory) = handler_test_state(fake.clone());
        let panel_response = invoke_handler_command(
            "panel_action",
            tauri::ipc::InvokeBody::Json(serde_json::json!({ "action": "grantAccessibility" })),
            state,
        );
        let panel_counts = (FakePlatform::count(&fake.settings_opens), FakePlatform::count(&fake.prompts));
        let _ = std::fs::remove_dir_all(&directory);

        assert!(
            settings_response.is_ok() && panel_response.is_ok(),
            "production Accessibility handlers failed: settings={settings_response:?}, panel={panel_response:?}"
        );
        assert_eq!((settings_counts, panel_counts), ((1, 0), (1, 0)));
    }

    #[test]
    fn p5_permission_notice_explains_access_without_a_settings_path() {
        let lower = ACCESSIBILITY_NOTICE_DETAIL.to_ascii_lowercase();
        assert!(lower.contains("allow gloss"));
        assert!(lower.contains("checks and the dictation key"));
        assert!(!lower.contains("privacy & security"));
        assert!(!lower.contains("accessibility →"));
    }
}
