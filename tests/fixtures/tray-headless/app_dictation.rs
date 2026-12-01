// Headless stand-in for dictation: scenarios flip `recording` to change the
// dictate row, the same visible change a real dictation stop produces.
use std::sync::atomic::Ordering;

pub fn toggle(_app: &tauri::AppHandle) {}

pub fn is_recording(state: &crate::state::AppState) -> bool {
    state.recording.load(Ordering::SeqCst)
}
