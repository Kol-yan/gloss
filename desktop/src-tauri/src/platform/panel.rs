//! Non-activating behaviour for the small floating windows (card, badge,
//! compact panel): clicking them must not pull Gloss to the front or move
//! keyboard focus out of the target app's text field.
//!
//! A full `NSPanel` swap of a Tauri-created window is not safe (Tauri owns
//! the `NSWindow` instance and its delegate chain), so this module applies
//! the panel-equivalent subset that is safe on an existing `NSWindow`:
//! the `NonactivatingPanel` style-mask bit plus `hidesOnDeactivate = false`.
//! The style-mask bit is what keeps the click from activating the app;
//! `becomesKeyOnlyIfNeeded` stays an `NSPanel`-only API and is sent only
//! when the underlying object actually implements it. Main thread only.

use objc2::MainThreadMarker;
use objc2_app_kit::{NSWindow, NSWindowStyleMask};
use objc2_foundation::NSObjectProtocol;

/// `NSPanelStyleMask::NonactivatingPanel == 1 << 7`, exposed by this crate
/// version as `NSWindowStyleMask::NonactivatingPanel` (verified by test).
pub const NON_ACTIVATING_PANEL_BIT: usize = 1 << 7;

/// Returns `current` with the non-activating bit set (idempotent, pure so it
/// can be unit-tested without AppKit).
pub fn with_non_activating_mask(current: usize) -> usize {
    current | NON_ACTIVATING_PANEL_BIT
}

/// Applies the non-activating configuration to a Tauri-created window.
/// Safe to call on every show: setting the same style-mask bit twice is a
/// no-op. Silently does nothing off the main thread or when the native
/// handle is unavailable.
#[cfg(target_os = "macos")]
pub fn apply_to_ns_window(ns_window: *mut std::ffi::c_void) {
    if ns_window.is_null() {
        return;
    }
    let Some(_mtm) = MainThreadMarker::new() else { return };
    // SAFETY: the pointer comes from Tauri's `ns_window()` for a live window
    // on the main thread; it is only borrowed for the duration of these
    // setter calls and never retained, released or closed.
    let window: &NSWindow = unsafe { &*ns_window.cast::<NSWindow>() };
    window.setStyleMask(window.styleMask() | NSWindowStyleMask::NonactivatingPanel);
    window.setHidesOnDeactivate(false);
    // `setBecomesKeyOnlyIfNeeded:` exists only on NSPanel. Tauri windows are
    // plain NSWindows, so send it only when the object implements it.
    use objc2::{msg_send, sel};
    let selector = sel!(setBecomesKeyOnlyIfNeeded:);
    if window.respondsToSelector(selector) {
        // SAFETY: guarded by `respondsToSelector`; the selector takes one
        // boolean and returns nothing on every AppKit version we target.
        unsafe {
            let _: () = msg_send![window, setBecomesKeyOnlyIfNeeded: true];
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn non_activating_bit_matches_the_crate_constant() {
        assert_eq!(NSWindowStyleMask::NonactivatingPanel.0, NON_ACTIVATING_PANEL_BIT);
    }

    #[test]
    fn mask_helper_sets_the_bit_and_is_idempotent() {
        assert_eq!(with_non_activating_mask(0), NON_ACTIVATING_PANEL_BIT);
        let titled_closable = 1usize | (1usize << 1);
        let once = with_non_activating_mask(titled_closable);
        assert_ne!(once & NON_ACTIVATING_PANEL_BIT, 0);
        assert_eq!(once & titled_closable, titled_closable);
        assert_eq!(with_non_activating_mask(once), once);
    }
}
