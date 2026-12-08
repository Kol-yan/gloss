//! Non-activating behaviour for the small floating windows (card, badge,
//! compact panel): clicking them must not pull Gloss to the front or move
//! keyboard focus out of the target app's text field.
//!
//! A full `NSPanel` swap of a Tauri-created window is not safe (Tauri owns
//! the `NSWindow` instance and its delegate chain), so this module keeps the
//! original window instance, class and delegate untouched and never changes
//! the window level here. It applies the panel-equivalent subset that is safe
//! on an existing `NSWindow`: the `NonactivatingPanel` style-mask bit plus
//! `hidesOnDeactivate = false`.
//!
//! Setting the style-mask bit alone does not synchronize the WindowServer
//! activation tag on an existing window: style mutations may rewrite the
//! activation tag, so the activation prevention is synchronized after the
//! mask change with a guarded private AppKit compatibility call
//! (`_setPreventsActivation:`), sent only when the object implements it.
//! This is not a claim of public `NSPanel` semantics: it is a narrow
//! compatibility synchronization, it runs before any ordering call, and a
//! missing implementation only leaves the previous best-effort behaviour.
//! Main thread only.

#[cfg(target_os = "macos")]
use objc2::MainThreadMarker;
#[cfg(target_os = "macos")]
use objc2_app_kit::{NSWindow, NSWindowStyleMask};
#[cfg(target_os = "macos")]
use objc2_foundation::NSObjectProtocol;

/// `NSPanelStyleMask::NonactivatingPanel == 1 << 7`, exposed by this crate
/// version as `NSWindowStyleMask::NonactivatingPanel` (verified by test).
pub const NON_ACTIVATING_PANEL_BIT: usize = 1 << 7;

/// Runs the activation-prevention sequence through injectable steps: the
/// style-mask change first (style mutations may rewrite activation tags),
/// then the guarded prevention sync with the requested boolean, then
/// keep-visible. Production passes the real AppKit calls; tests record the
/// call order and the synced boolean, so the recorded run exercises the
/// same sequence the window show path uses.
pub fn run_activation_sequence(
    apply_style_mask: impl FnOnce(),
    sync_prevents: impl FnOnce(bool),
    keep_visible: impl FnOnce(),
    capability_present: bool,
    prevents_activation: bool,
) {
    apply_style_mask();
    if capability_present {
        sync_prevents(prevents_activation);
    }
    keep_visible();
}

/// Returns `current` with the non-activating bit set (idempotent, pure so it
/// can be unit-tested without AppKit).
pub fn with_non_activating_mask(current: usize) -> usize {
    current | NON_ACTIVATING_PANEL_BIT
}

/// Applies the non-activating configuration to a Tauri-created window.
/// Safe to call on every show: setting the same style-mask bit twice is a
/// no-op. Silently does nothing off the main thread or when the native
/// handle is unavailable.
///
/// Floating-surface behaviour (badge, card, compact panel): synchronizes
/// activation prevention as true after the mask change. The explicit
/// hotkey/menu panel path must keep keyboard focus and uses
/// `apply_for_focused_window` instead, which actively synchronizes false:
/// the panel window is reused after compact, so a stale true would persist.
#[cfg(target_os = "macos")]
pub fn apply_to_ns_window(ns_window: *mut std::ffi::c_void) {
    apply_to_ns_window_with_prevention(ns_window, true);
}

/// Focused-window variant for the explicit hotkey/menu panel path: applies
/// the same mask subset, then actively synchronizes the prevention flag as
/// false (same guarded setter) so a reused window stops preventing
/// activation, then the caller gives it focus with `set_focus`.
#[cfg(target_os = "macos")]
pub fn apply_for_focused_window(ns_window: *mut std::ffi::c_void) {
    apply_to_ns_window_with_prevention(ns_window, false);
}

#[cfg(target_os = "macos")]
fn apply_to_ns_window_with_prevention(ns_window: *mut std::ffi::c_void, prevents_activation: bool) {
    if ns_window.is_null() {
        return;
    }
    let Some(_mtm) = MainThreadMarker::new() else { return };
    // SAFETY: the pointer comes from Tauri's `ns_window()` for a live window
    // on the main thread; it is only borrowed for the duration of these
    // setter calls and never retained, released or closed.
    let window: &NSWindow = unsafe { &*ns_window.cast::<NSWindow>() };
    use objc2::{msg_send, sel};
    // Mask first: style mutations may rewrite activation tags, so the
    // guarded prevention sync follows the mask change and precedes any
    // ordering call. Private AppKit compatibility API, guarded by
    // `respondsToSelector`; the window instance, class, delegate and level
    // stay untouched.
    let prevents_selector = sel!(_setPreventsActivation:);
    let capability_present = window.respondsToSelector(prevents_selector);
    if !capability_present {
        // Guarded API unavailable: keep the previous best-effort behaviour
        // (style-mask only) and note it once.
        use std::sync::Once;
        static WARN_ONCE: Once = Once::new();
        WARN_ONCE.call_once(|| {
            log::warn!("[gloss] panel: _setPreventsActivation unavailable, using style-mask only");
        });
    }
    run_activation_sequence(
        || {
            window.setStyleMask(window.styleMask() | NSWindowStyleMask::NonactivatingPanel);
        },
        |prevents: bool| {
            // SAFETY: guarded by `respondsToSelector`; the selector takes
            // one boolean and returns nothing on the AppKit versions we
            // target.
            unsafe {
                let _: () = msg_send![window, _setPreventsActivation: prevents];
            }
        },
        || window.setHidesOnDeactivate(false),
        capability_present,
        prevents_activation,
    );
    // `setBecomesKeyOnlyIfNeeded:` exists only on NSPanel. Tauri windows are
    // plain NSWindows, so send it only when the object implements it.
    let key_selector = sel!(setBecomesKeyOnlyIfNeeded:);
    if window.respondsToSelector(key_selector) {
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
    use std::cell::RefCell;

    fn record_run(calls: &RefCell<Vec<(&'static str, Option<bool>)>>, capability_present: bool, prevents: bool) {
        run_activation_sequence(
            || calls.borrow_mut().push(("style-mask", None)),
            |value: bool| calls.borrow_mut().push(("sync-prevents", Some(value))),
            || calls.borrow_mut().push(("keep-visible", None)),
            capability_present,
            prevents,
        );
    }

    fn record_order(capability_present: bool, prevents: bool) -> Vec<(&'static str, Option<bool>)> {
        let calls = RefCell::new(Vec::new());
        record_run(&calls, capability_present, prevents);
        calls.into_inner()
    }

    #[test]
    #[cfg(target_os = "macos")]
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

    #[test]
    fn keep_path_syncs_true_after_the_mask() {
        assert_eq!(
            record_order(true, true),
            vec![
                ("style-mask", None),
                ("sync-prevents", Some(true)),
                ("keep-visible", None),
            ]
        );
    }

    #[test]
    fn take_path_actively_syncs_false_to_clear_stale_prevention() {
        // The panel window is reused after compact: skipping the sync would
        // leave a stale true behind, so the focused path writes false.
        assert_eq!(
            record_order(true, false),
            vec![
                ("style-mask", None),
                ("sync-prevents", Some(false)),
                ("keep-visible", None),
            ]
        );
    }

    #[test]
    fn keep_take_keep_resets_prevention_between_shows() {
        let calls = RefCell::new(Vec::new());
        record_run(&calls, true, true);
        record_run(&calls, true, false);
        record_run(&calls, true, true);
        let synced: Vec<Option<bool>> = calls
            .into_inner()
            .into_iter()
            .filter_map(|(step, value)| (step == "sync-prevents").then_some(value))
            .collect();
        assert_eq!(synced, vec![Some(true), Some(false), Some(true)]);
    }

    #[test]
    fn sync_step_is_skipped_without_capability() {
        assert_eq!(
            record_order(false, true),
            vec![("style-mask", None), ("keep-visible", None)]
        );
        assert_eq!(
            record_order(false, false),
            vec![("style-mask", None), ("keep-visible", None)]
        );
    }

    #[test]
    fn mask_helper_preserves_other_bits() {
        let titled = 1usize;
        let result = with_non_activating_mask(titled);
        assert_eq!(result & titled, titled);
        assert_eq!(result, titled | NON_ACTIVATING_PANEL_BIT);
    }
}
