// Headless stand-in for `AppState`: the same tray handle store the
// production module drives, plus the dictation and word state scenarios flip.
use std::sync::atomic::AtomicBool;
use std::sync::{Mutex, MutexGuard, OnceLock};

use crate::settings::{Settings, SettingsStore};
use crate::tray::TrayHandles;

/// Locks a mutex even if a thread panicked while holding it: the data is
/// plain state that stays usable.
pub fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[derive(Debug, Clone, Default)]
pub struct AccountView {
    pub signed_in: bool,
    pub display_name: Option<String>,
}

pub struct AppState {
    pub settings: Mutex<Settings>,
    pub account: Mutex<AccountView>,
    pub engine_problem: Mutex<Option<&'static str>>,
    pub current_program: Mutex<Option<String>>,
    pub tray: Mutex<Option<TrayHandles>>,
    pub store: SettingsStore,
    pub recording: AtomicBool,
    pub words: Mutex<Vec<(String, bool)>>,
    /// The row for an app macOS keeps gloss out of.
    pub allow: Mutex<Option<String>>,
    pub new_version: Mutex<Option<String>>,
}

impl AppState {
    pub fn new() -> Self {
        Self {
            settings: Mutex::new(Settings::default()),
            account: Mutex::new(AccountView::default()),
            engine_problem: Mutex::new(None),
            current_program: Mutex::new(None),
            tray: Mutex::new(None),
            store: SettingsStore,
            recording: AtomicBool::new(false),
            words: Mutex::new(Vec::new()),
            allow: Mutex::new(None),
            new_version: Mutex::new(None),
        }
    }

    pub fn settings(&self) -> Settings {
        lock(&self.settings).clone()
    }

    pub fn access_row(&self, _front: Option<&str>) -> Option<String> {
        lock(&self.allow).clone()
    }

    pub fn new_version(&self) -> Option<String> {
        lock(&self.new_version).clone()
    }

    pub fn origin(&self) -> String {
        "gloss://local".into()
    }
}

pub fn state() -> &'static AppState {
    static STATE: OnceLock<AppState> = OnceLock::new();
    STATE.get_or_init(AppState::new)
}

pub fn publish(_app: &tauri::AppHandle) {}
