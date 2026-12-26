// Headless stand-in for the auto-check runtime the tray toggle notifies.
// Records the notification order so a test can assert that a successful
// save is followed by a cache invalidation before `settings_changed`.
use std::sync::Mutex;

static EVENTS: Mutex<Vec<&'static str>> = Mutex::new(Vec::new());

pub fn record_event(name: &'static str) {
    EVENTS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .push(name);
}

pub fn reset_events() {
    EVENTS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clear();
}

pub fn events() -> String {
    EVENTS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .join("|")
}

pub mod runtime {
    use super::record_event;

    pub fn invalidate_model_cache() {
        record_event("invalidate_model_cache");
    }

    pub fn settings_changed(_app: &tauri::AppHandle) {
        record_event("settings_changed");
    }
}
