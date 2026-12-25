// Headless stand-in for the check entry point the tray menu event calls.
pub fn start(_app: &tauri::AppHandle) {}

/// Headless stand-in for the way to the access steps.
pub fn allow_access(_app: &tauri::AppHandle) -> bool {
    true
}
