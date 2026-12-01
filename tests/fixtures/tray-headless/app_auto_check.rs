// Headless stand-in for the auto-check runtime the tray toggle notifies.
pub mod runtime {
    pub fn settings_changed(_app: &tauri::AppHandle) {}
}
