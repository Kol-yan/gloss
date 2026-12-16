//! Snapshot of the source app's focused window for the floating badge/card.
//!
//! The runtime keeps a [`SourceWindow`] for the process the badge belongs
//! to, so a window that grows to fit its content can be re-anchored, and so
//! a stale target (hidden, minimized, moved, closed, or replaced by another
//! window on the same frame) is dropped instead of drawn over the wrong
//! place. Metadata only: the retained window handle, process identity, the
//! minimized flag and the frame. Never reads values, selections or text.
//!
//! macOS only. Native entry points ([`SourceWindow::capture`] and
//! [`SourceWindow::unchanged_and_visible`]) perform Accessibility calls and
//! are never invoked from tests; the decision itself is the pure
//! [`window_unchanged`] helper below, which tests drive directly.

use std::ptr::NonNull;

use objc2_app_kit::NSRunningApplication;
use objc2_application_services::{AXError, AXUIElement, AXValue, AXValueType};
use objc2_core_foundation::{CFBoolean, CFRetained, CFString, CFType, CGPoint, CGSize};

/// A source app's focused window at capture time: the retained Accessibility
/// handle of the focused window, its process and its frame (points,
/// top-left origin). The exact handle is what tells a closed window apart
/// from another window later opened on the same frame.
pub struct SourceWindow {
    element: CFRetained<AXUIElement>,
    pid: i32,
    frame: (f64, f64, f64, f64),
}

// SAFETY: the retained handle is only ever used for metadata attribute
// reads, which the Accessibility server serialises per element; the same
// pattern already guards the element registry in `platform/macos.rs`.
unsafe impl Send for SourceWindow {}

/// The fresh metadata one validity check observes. Built from native calls
/// in production and by hand in tests.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct WindowState {
    /// The process exists and is neither hidden nor terminated.
    pub app_alive: bool,
    /// Whether the focused window is the same Accessibility object as the
    /// captured one (CFEqual on the retained handle). Compared only when the
    /// app answers `AXFocusedWindow`; no answer counts as same here, and the
    /// retained handle's own readability decides. A different window on the
    /// same frame reads as changed.
    pub same_handle: bool,
    /// The focused window's `AXMinimized` flag. `None` means the attribute
    /// could not be read, which fails closed.
    pub minimized: Option<bool>,
    /// The focused window's frame, when it could be read.
    pub frame: Option<(f64, f64, f64, f64)>,
}

/// Pure: whether a freshly observed [`WindowState`] still matches the
/// captured frame and handle. A hidden or terminated app, a replaced
/// window, an unknown or set minimized flag, a missing frame or a moved
/// frame all read as changed.
pub fn window_unchanged(captured: (f64, f64, f64, f64), current: &WindowState) -> bool {
    if !current.app_alive || !current.same_handle {
        return false;
    }
    if !matches!(current.minimized, Some(false)) {
        return false;
    }
    let Some(frame) = current.frame else { return false };
    frames_match(captured, frame)
}

/// Two Accessibility frames are the same window position when every edge is
/// within half a point: AX rounds to whole points on most apps.
fn frames_match(a: (f64, f64, f64, f64), b: (f64, f64, f64, f64)) -> bool {
    const EPSILON: f64 = 0.5;
    (a.0 - b.0).abs() <= EPSILON
        && (a.1 - b.1).abs() <= EPSILON
        && (a.2 - b.2).abs() <= EPSILON
        && (a.3 - b.3).abs() <= EPSILON
}

/// Whether two AX elements are the same Accessibility object (CFEqual).
/// Handle identity only; no attribute is read.
fn same_ax_element(a: &AXUIElement, b: &AXUIElement) -> bool {
    // SAFETY: every AXUIElementRef is a CFTypeRef and CFEqual dispatches on
    // the runtime type; no object content is read.
    unsafe {
        let a = &*(a as *const AXUIElement as *const CFType);
        let b = &*(b as *const AXUIElement as *const CFType);
        a == b
    }
}

impl SourceWindow {
    /// The window's frame at capture time (points, top-left origin): the
    /// field badge's window anchors sit inside it.
    pub fn frame(&self) -> (f64, f64, f64, f64) {
        self.frame
    }

    /// Snapshots the focused window of `pid`, retaining its exact
    /// Accessibility handle. Returns `None` for gloss itself (rejected
    /// before ANY Accessibility call), for hidden or terminated apps, and
    /// when the focused window cannot be read or is minimized.
    pub fn capture(pid: i32) -> Option<Self> {
        if pid == std::process::id() as i32 {
            return None;
        }
        // SAFETY: every AX call below uses valid elements and attribute
        // names and checks its status; only metadata (handle, minimized
        // flag, position, size) is requested, never a value or selection.
        unsafe {
            let running = NSRunningApplication::runningApplicationWithProcessIdentifier(pid)?;
            if running.isHidden() || running.isTerminated() {
                return None;
            }
            let application = AXUIElement::new_application(pid);
            let _ = application.set_messaging_timeout(0.4);
            let focused: CFRetained<AXUIElement> = copy_attribute(&application, "AXFocusedWindow")?.downcast().ok()?;
            if read_minimized(&focused) != Some(false) {
                return None;
            }
            let frame = window_frame(&focused)?;
            Some(Self { element: focused, pid, frame })
        }
    }

    /// Whether the snapshotted window is still a visible window of the same
    /// process: the app exists, is not hidden or terminated, and the
    /// RETAINED handle still answers unminimized on the same frame. When the
    /// app does answer `AXFocusedWindow`, it must be the same handle, so a
    /// replacement window fails; when it does not answer, that absence alone
    /// does not defeat a valid retained handle. Never reads values, selected
    /// text or any string content.
    pub fn unchanged_and_visible(&self) -> bool {
        if self.pid == std::process::id() as i32 {
            return false;
        }
        // SAFETY: as in `capture`: metadata attributes only.
        (|| -> Option<bool> {
            unsafe {
                let running = NSRunningApplication::runningApplicationWithProcessIdentifier(self.pid)?;
                if running.isHidden() || running.isTerminated() {
                    return None;
                }
                let application = AXUIElement::new_application(self.pid);
                let _ = application.set_messaging_timeout(0.4);
                let focused: Option<CFRetained<AXUIElement>> =
                    copy_attribute(&application, "AXFocusedWindow").and_then(|value| value.downcast().ok());
                // A focused window that is not ours means replacement. No
                // answer means no comparison: ordinary focus moves are the
                // reader's tokens and notices to handle, and capture already
                // required the source before opening.
                let same_handle = focused.as_ref().is_none_or(|window| same_ax_element(window, &self.element));
                let retained = WindowState {
                    app_alive: true,
                    same_handle,
                    minimized: read_minimized(&self.element),
                    frame: window_frame(&self.element),
                };
                Some(window_unchanged(self.frame, &retained))
            }
        })()
        .unwrap_or(false)
    }
}

/// The `AXMinimized` flag of one window element, or `None` when it cannot
/// be read. Unknown fails closed at every use site.
unsafe fn read_minimized(window: &AXUIElement) -> Option<bool> {
    // SAFETY: attribute read on a retained element; the status is checked.
    unsafe {
        copy_attribute(window, "AXMinimized")
            .and_then(|value| value.downcast::<CFBoolean>().ok())
            .map(|value| value.as_bool())
    }
}

/// The frame of one window element from `AXPosition` and `AXSize`.
/// Position and size reads only; no value, selection or text.
unsafe fn window_frame(window: &AXUIElement) -> Option<(f64, f64, f64, f64)> {
    // SAFETY: attribute reads on a retained element; statuses are checked.
    unsafe {
        let (x, y) = copy_attribute(window, "AXPosition")
            .and_then(|value| value.downcast::<AXValue>().ok())
            .and_then(|value| ax_point(&value))?;
        let (width, height) = copy_attribute(window, "AXSize")
            .and_then(|value| value.downcast::<AXValue>().ok())
            .and_then(|value| ax_size(&value))?;
        Some((x, y, width, height))
    }
}

unsafe fn copy_attribute(element: &AXUIElement, name: &'static str) -> Option<CFRetained<CFType>> {
    let attribute = CFString::from_static_str(name);
    let mut value: *const CFType = std::ptr::null();
    // SAFETY: `value` is a valid out pointer; on success it holds a +1 reference.
    let status = unsafe { element.copy_attribute_value(&attribute, NonNull::from(&mut value)) };
    if status != AXError::Success {
        return None;
    }
    let value = NonNull::new(value.cast_mut())?;
    // SAFETY: the Copy rule gives us ownership of the returned reference.
    Some(unsafe { CFRetained::from_raw(value) })
}

// SAFETY: the out pointer is a plain C struct of the requested type.
unsafe fn ax_point(value: &AXValue) -> Option<(f64, f64)> {
    let mut out = CGPoint { x: 0.0, y: 0.0 };
    unsafe { value.value(AXValueType::CGPoint, NonNull::from(&mut out).cast()) }.then_some((out.x, out.y))
}

// SAFETY: the out pointer is a plain C struct of the requested type.
unsafe fn ax_size(value: &AXValue) -> Option<(f64, f64)> {
    let mut out = CGSize { width: 0.0, height: 0.0 };
    unsafe { value.value(AXValueType::CGSize, NonNull::from(&mut out).cast()) }.then_some((out.width, out.height))
}

#[cfg(test)]
mod snapshot_tests {
    use super::{WindowState, window_unchanged};

    fn alive(frame: Option<(f64, f64, f64, f64)>) -> WindowState {
        WindowState { app_alive: true, same_handle: true, minimized: Some(false), frame }
    }

    #[test]
    fn same_window_and_frame_counts_as_unchanged() {
        let frame = (100.0, 200.0, 800.0, 600.0);
        assert!(window_unchanged(frame, &alive(Some(frame))));
    }

    #[test]
    fn sub_point_rounding_still_counts_as_unchanged() {
        let captured = (100.0, 200.0, 800.0, 600.0);
        assert!(window_unchanged(captured, &alive(Some((100.4, 200.0, 800.0, 600.0)))));
    }

    #[test]
    fn moved_window_counts_as_changed() {
        let captured = (100.0, 200.0, 800.0, 600.0);
        assert!(!window_unchanged(captured, &alive(Some((300.0, 200.0, 800.0, 600.0)))));
        assert!(!window_unchanged(captured, &alive(Some((100.0, 200.0, 1024.0, 600.0)))));
    }

    #[test]
    fn replaced_window_on_the_same_frame_counts_as_changed() {
        // The source closed and another window opened exactly where it was:
        // the frame matches but the handle does not.
        let captured = (100.0, 200.0, 800.0, 600.0);
        let replaced =
            WindowState { app_alive: true, same_handle: false, minimized: Some(false), frame: Some(captured) };
        assert!(!window_unchanged(captured, &replaced));
    }

    #[test]
    fn hidden_app_minimized_unknown_or_missing_state_counts_as_changed() {
        let captured = (100.0, 200.0, 800.0, 600.0);
        assert!(!window_unchanged(
            captured,
            &WindowState { app_alive: false, same_handle: true, minimized: Some(false), frame: Some(captured) }
        ));
        assert!(!window_unchanged(
            captured,
            &WindowState { app_alive: true, same_handle: true, minimized: Some(true), frame: Some(captured) }
        ));
        // A missing AXMinimized read fails closed instead of passing open.
        assert!(!window_unchanged(
            captured,
            &WindowState { app_alive: true, same_handle: true, minimized: None, frame: Some(captured) }
        ));
        assert!(!window_unchanged(captured, &alive(None)));
    }
}
