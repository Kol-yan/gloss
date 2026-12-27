//! Coordinates the native features that depend on Accessibility permission.

use std::sync::Arc;

use crate::platform::{FocusedApp, Permission, Platform};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PermissionState {
    Granted,
    /// Only some apps are allowed.
    Partial,
    Missing,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PermissionChange {
    InitialGranted,
    InitialMissing,
    Granted,
    /// From some apps to all of them.
    Widened,
    /// From all apps to some of them.
    Narrowed,
    Revoked,
    Unchanged,
}

pub const ACCESSIBILITY_NOTICE_TITLE: &str = "macOS blocks gloss in your apps";
pub const ACCESSIBILITY_NOTICE_DETAIL: &str = "Allow gloss again for checks and the dictation key.";

/// What the parts of macOS Settings are called, for the "?" texts. The name
/// changed together with the choice of single apps.
pub fn section_name(per_app: bool) -> &'static str {
    if per_app { "System & App Protection Override" } else { "Accessibility" }
}

/// The title of the card after the check shortcut in an app macOS keeps
/// gloss out of; None where gloss may work.
pub fn blocked_title(platform: &dyn Platform, app: Option<FocusedApp>) -> Option<String> {
    let blocked = match app {
        Some(app) => platform.app_blocked(app),
        None => platform.accessibility() == Permission::Missing,
    };
    let name = || app.and_then(|app| platform.app_name(app)).map(|name| name.trim().to_owned());
    blocked.then(|| {
        let place = name().filter(|name| !name.is_empty()).unwrap_or_else(|| "this app".to_owned());
        format!("macOS blocks gloss in {place}")
    })
}

/// The menu bar row that leads to the access steps, or None while gloss may
/// work in the app in front.
pub fn menu_row(platform: &dyn Platform, front: Option<&str>) -> Option<String> {
    match platform.accessibility() {
        Permission::Missing => Some("Allow gloss in your apps\u{2026}".to_owned()),
        Permission::Partial => {
            // The menu names the app it last saw in front. The answer is about
            // the app in front now, so the two must be the same app.
            let app = platform.focused_app()?;
            let name = platform.app_name(app)?;
            // In a browser with the gloss extension nothing is missing.
            (Some(name.as_str()) == front && !platform.writing_app_owned(app) && platform.app_blocked(app))
                .then(|| format!("Allow gloss in {name}\u{2026}"))
        }
        Permission::Granted | Permission::NotRequired => None,
    }
}

/// The window a launch opens.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FirstWindow {
    Access,
    Settings,
}

/// macOS still keeps gloss out of some apps, or of all of them.
pub fn needs_access(access: Permission) -> bool {
    matches!(access, Permission::Missing | Permission::Partial)
}

/// The very first launch without full access shows the steps; every other
/// launch that opens a window opens Settings.
pub fn first_window(first_launch: bool, access: Permission) -> FirstWindow {
    if first_launch && needs_access(access) { FirstWindow::Access } else { FirstWindow::Settings }
}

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
    /// Any change after the first reading, once the work above is done.
    fn access_changed(&self, _state: PermissionState) {}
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
            (None, PermissionState::Granted | PermissionState::Partial) => PermissionChange::InitialGranted,
            (None, PermissionState::Missing) => PermissionChange::InitialMissing,
            (Some(previous), next) if previous == next => PermissionChange::Unchanged,
            (Some(PermissionState::Missing), _) => PermissionChange::Granted,
            (Some(_), PermissionState::Missing) => PermissionChange::Revoked,
            (Some(_), PermissionState::Granted) => PermissionChange::Widened,
            (Some(_), PermissionState::Partial) => PermissionChange::Narrowed,
        };
        self.last = Some(current);

        match change {
            // The key monitor is taken anew when access widens: one installed
            // with access to a few apps may not hear the key in the others.
            PermissionChange::InitialGranted | PermissionChange::Granted | PermissionChange::Widened => {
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
            PermissionChange::Narrowed | PermissionChange::Unchanged => {}
        }
        if !matches!(
            change,
            PermissionChange::InitialGranted | PermissionChange::InitialMissing | PermissionChange::Unchanged
        ) {
            self.backend.access_changed(current);
        }
        change
    }
}

/// Maps the platform permission onto the monitor's permission state.
pub fn permission_state(permission: crate::platform::Permission) -> PermissionState {
    match permission {
        crate::platform::Permission::Granted => PermissionState::Granted,
        crate::platform::Permission::Partial => PermissionState::Partial,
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
    if permission != PermissionState::Granted {
        prompt();
    }
    open()
}

pub const ACCESSIBILITY_SETTINGS_OPEN_ERROR: &str =
    "System Settings could not be opened. Open it yourself, then Privacy & Security, and allow gloss.";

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
        changes: Mutex<Vec<PermissionState>>,
        blocked: Mutex<Vec<i32>>,
        extension: std::sync::atomic::AtomicBool,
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
                changes: Mutex::new(Vec::new()),
                blocked: Mutex::new(Vec::new()),
                extension: std::sync::atomic::AtomicBool::new(false),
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

        fn access_changed(&self, state: PermissionState) {
            self.changes.lock().unwrap().push(state);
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
            Some(crate::platform::FocusedApp { pid: 7 })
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
                PermissionState::Partial => crate::platform::Permission::Partial,
                PermissionState::Missing => crate::platform::Permission::Missing,
            }
        }

        fn app_blocked(&self, app: crate::platform::FocusedApp) -> bool {
            match self.permission() {
                PermissionState::Granted => false,
                PermissionState::Partial => self.blocked.lock().unwrap().contains(&app.pid),
                PermissionState::Missing => true,
            }
        }

        fn writing_app_owned(&self, _: crate::platform::FocusedApp) -> bool {
            self.extension.load(Ordering::SeqCst)
        }

        fn app_name(&self, app: crate::platform::FocusedApp) -> Option<String> {
            (app.pid == 7).then(|| "Notes".to_owned())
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
    }

    #[test]
    fn access_to_some_apps_starts_the_watchers_and_is_not_full_access() {
        let fake = FakePlatform::new(PermissionState::Partial);
        let mut monitor = PermissionMonitor::new(fake.clone());
        assert_eq!(monitor.refresh(), PermissionChange::InitialGranted);
        assert_eq!(FakePlatform::count(&fake.watcher_starts), 1);

        fake.set_permission(PermissionState::Granted);
        assert_eq!(monitor.refresh(), PermissionChange::Widened);
        assert_eq!(FakePlatform::count(&fake.key_starts), 2, "the dictation key is taken again with full access");

        fake.set_permission(PermissionState::Partial);
        assert_eq!(monitor.refresh(), PermissionChange::Narrowed);
        assert_eq!(FakePlatform::count(&fake.revocations), 0, "gloss still works in some apps");
        assert_eq!(FakePlatform::count(&fake.watcher_stops), 0);
        assert_eq!(monitor.refresh(), PermissionChange::Unchanged);
        assert_eq!(*fake.changes.lock().unwrap(), [PermissionState::Granted, PermissionState::Partial]);
    }

    #[test]
    fn the_first_window_is_told_when_access_arrives_while_gloss_runs() {
        let fake = FakePlatform::new(PermissionState::Missing);
        let mut monitor = PermissionMonitor::new(fake.clone());
        monitor.refresh();
        assert!(fake.changes.lock().unwrap().is_empty());
        fake.set_permission(PermissionState::Granted);
        monitor.refresh();
        monitor.refresh();
        assert_eq!(*fake.changes.lock().unwrap(), [PermissionState::Granted]);
    }

    #[test]
    fn a_mac_that_already_allows_gloss_never_sees_the_steps() {
        for first_launch in [true, false] {
            assert_eq!(first_window(first_launch, Permission::Granted), FirstWindow::Settings);
            assert_eq!(first_window(first_launch, Permission::NotRequired), FirstWindow::Settings);
        }
        assert_eq!(first_window(false, Permission::Missing), FirstWindow::Settings);
        let allowed = FakePlatform::new(PermissionState::Granted);
        let front = Some(FocusedApp { pid: 7 });
        assert_eq!(menu_row(allowed.as_ref(), Some("Notes")), None);
        assert_eq!(blocked_title(allowed.as_ref(), front), None);
    }

    #[test]
    fn the_first_launch_without_full_access_shows_the_steps() {
        assert_eq!(first_window(true, Permission::Missing), FirstWindow::Access);
        assert_eq!(first_window(true, Permission::Partial), FirstWindow::Access);
    }

    #[test]
    fn a_blocked_app_is_named_in_the_card_and_in_the_menu_and_an_allowed_one_is_not() {
        let fake = FakePlatform::new(PermissionState::Partial);
        let notes = Some(FocusedApp { pid: 7 });
        assert_eq!(blocked_title(fake.as_ref(), notes), None);
        assert_eq!(menu_row(fake.as_ref(), Some("Notes")), None);
        fake.blocked.lock().unwrap().push(7);
        assert_eq!(blocked_title(fake.as_ref(), notes).as_deref(), Some("macOS blocks gloss in Notes"));
        assert_eq!(menu_row(fake.as_ref(), Some("Notes")).as_deref(), Some("Allow gloss in Notes\u{2026}"));
        // The menu still names the app that was in front before: say nothing.
        assert_eq!(menu_row(fake.as_ref(), Some("Mail")), None);
        fake.extension.store(true, Ordering::SeqCst);
        assert_eq!(menu_row(fake.as_ref(), Some("Notes")), None, "the browser extension works there");

        fake.set_permission(PermissionState::Missing);
        assert_eq!(blocked_title(fake.as_ref(), None).as_deref(), Some("macOS blocks gloss in this app"));
        assert_eq!(menu_row(fake.as_ref(), None).as_deref(), Some("Allow gloss in your apps\u{2026}"));
    }

    #[test]
    fn partial_access_asks_macos_for_all_apps() {
        let prompts = AtomicUsize::new(0);
        let ask = |state| {
            open_accessibility_settings(
                state,
                || {
                    prompts.fetch_add(1, Ordering::SeqCst);
                },
                || true,
            )
        };
        assert!(ask(PermissionState::Partial));
        assert_eq!(prompts.load(Ordering::SeqCst), 1);
        assert!(ask(PermissionState::Granted));
        assert_eq!(prompts.load(Ordering::SeqCst), 1);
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
