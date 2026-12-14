//! AppKit events the field reader needs besides Accessibility: another app
//! coming to the front, and the scroll wheel (Accessibility has no scroll
//! notification). Both are installed on the main thread and only hand a
//! signal on; the global monitor observes and never intercepts events.

use std::ptr::NonNull;

use block2::RcBlock;
use objc2::msg_send;
use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject, NSObjectProtocol, ProtocolObject};
use objc2_app_kit::{NSEvent, NSEventMask, NSWorkspace, NSWorkspaceDidActivateApplicationNotification};
use objc2_foundation::{NSNotification, NSString};

/// Distributed notifications the login screen posts. Delivered as plain
/// strings because the constant is not part of the SDK headers.
pub const SCREEN_LOCKED_NOTIFICATION: &str = "com.apple.screenIsLocked";
pub const SCREEN_UNLOCKED_NOTIFICATION: &str = "com.apple.screenIsUnlocked";

/// Installed subscriptions; dropping them removes all six.
pub struct Subscriptions {
    activation: Retained<ProtocolObject<dyn NSObjectProtocol>>,
    scroll: Option<Retained<AnyObject>>,
    mouse: Option<Retained<AnyObject>>,
    presses: Option<(Retained<AnyObject>, Retained<AnyObject>)>,
    local_press: Option<Retained<AnyObject>>,
    /// Distributed-notification observer tokens, owned by the center.
    security: Option<(*mut AnyObject, *mut AnyObject)>,
}

impl Subscriptions {
    /// Routes one security notification to the matching closure.
    pub fn security_change_from_name(name: &str) -> Option<bool> {
        match name {
            SCREEN_LOCKED_NOTIFICATION => Some(true),
            SCREEN_UNLOCKED_NOTIFICATION => Some(false),
            _ => None,
        }
    }
}

/// Calls `on_activate` when any app becomes frontmost and `on_scroll` for
/// every scroll wheel or trackpad scroll over another app. Main thread only.
pub fn subscribe(
    on_activate: impl Fn() + 'static,
    on_scroll: impl Fn() + 'static,
    on_locked: impl Fn() + Send + 'static,
    on_unlocked: impl Fn() + Send + 'static,
) -> Subscriptions {
    let center = NSWorkspace::sharedWorkspace().notificationCenter();
    let activated = RcBlock::new(move |_notification: NonNull<NSNotification>| on_activate());
    // SAFETY: the notification name is an AppKit constant; a nil queue runs the
    // block on the posting (main) thread, and the block only sends a signal.
    let activation = unsafe {
        center.addObserverForName_object_queue_usingBlock(
            Some(NSWorkspaceDidActivateApplicationNotification),
            None,
            None,
            &activated,
        )
    };
    let scrolled = RcBlock::new(move |event: NonNull<NSEvent>| {
        // SAFETY: the event is valid for the callback. Only its scroll delta,
        // not the gesture phase or any content, can move the underlines.
        let event = unsafe { event.as_ref() };
        if event.scrollingDeltaX() != 0.0 || event.scrollingDeltaY() != 0.0 {
            on_scroll();
        }
    });
    let scroll = NSEvent::addGlobalMonitorForEventsMatchingMask_handler(NSEventMask::ScrollWheel, &scrolled);
    let security = subscribe_security(on_locked, on_unlocked);
    Subscriptions { activation, scroll, mouse: None, presses: None, local_press: None, security }
}

/// The last left-mousedown seen by the local monitor: capture time, AppKit
/// screen point (origin bottom-left) and the event window's number. A
/// global monitor never fires for gloss's own windows, so a badge press is
/// only visible here. The monitor never intercepts: the event is returned
/// unmodified.
static LAST_LOCAL_PRESS: std::sync::Mutex<Option<(std::time::Instant, f64, f64, i64)>> =
    std::sync::Mutex::new(None);

/// Records one local mousedown. Pure seam for the reader and its tests.
pub fn note_local_press(x: f64, y: f64, window_number: i64) {
    *LAST_LOCAL_PRESS.lock().unwrap() = Some((std::time::Instant::now(), x, y, window_number));
}

/// Reads the last local mousedown without consuming it. The reader only
/// takes ownership after validating the suggestion window and capture time.
pub fn local_press() -> Option<(std::time::Instant, f64, f64, i64)> {
    *LAST_LOCAL_PRESS.lock().unwrap()
}

#[cfg(test)]
pub fn take_local_press() -> Option<(std::time::Instant, f64, f64, i64)> {
    LAST_LOCAL_PRESS.lock().unwrap().take()
}

/// Discards the recorded local mousedown only when it is not newer than
/// `at`: a queued older source event must never erase a newer own press,
/// while a confirmed real input clears the stale record so it cannot
/// repopulate the reader's pending press on the next missing-focus read.
pub fn discard_local_press_through(at: std::time::Instant) {
    let mut slot = LAST_LOCAL_PRESS.lock().unwrap();
    if slot.is_some_and(|(captured_at, _, _, _)| captured_at <= at) {
        *slot = None;
    }
}

/// Local left-mousedown monitor: unlike the global press monitors it also
/// fires for gloss's own floating windows (badge, card, compact), and it
/// runs before the event is dispatched. It still cannot promise to run
/// before the workspace activation notification for the same click (both
/// ride the main thread with no documented order), so the reader also
/// re-checks the pointer against the visible badge frame when an own
/// activation arrives. The handler only records position, window number
/// and time, never content.
pub fn subscribe_local_presses(
    on_local_down: impl Fn(f64, f64, i64) + 'static,
) -> Option<Retained<AnyObject>> {
    let down = RcBlock::new(move |event: NonNull<NSEvent>| {
        let point = NSEvent::mouseLocation();
        // SAFETY: the event is valid for the duration of the monitor
        // callback; only its window number is read, never its content.
        let number = unsafe { event.as_ref() }.windowNumber();
        on_local_down(point.x, point.y, number as i64);
        // Returning the event unmodified keeps the dispatch intact.
        event.as_ptr() as *mut NSEvent
    });
    // SAFETY: the block returns the received event pointer, which is what a
    // local monitor must hand back.
    unsafe { NSEvent::addLocalMonitorForEventsMatchingMask_handler(NSEventMask::LeftMouseDown, &down) }
}

/// Keeps a local-press monitor alive with the other subscriptions.
pub fn attach_local_presses(subscriptions: &mut Subscriptions, monitor: Option<Retained<AnyObject>>) {
    subscriptions.local_press = monitor;
}

/// Subscribes to the screen lock and unlock distributed notifications the
/// login screen posts. Routed through the Objective-C runtime directly, so
/// this file needs no new dependency feature. The token pointers are owned
/// by the notification center, which also removes them in `Drop`.
fn subscribe_security(
    on_locked: impl Fn() + Send + 'static,
    on_unlocked: impl Fn() + Send + 'static,
) -> Option<(*mut AnyObject, *mut AnyObject)> {
    let Some(class) = AnyClass::get(c"NSDistributedNotificationCenter") else { return None };
    // SAFETY: the class exists on macOS and `defaultCenter` answers a valid
    // center for the life of the process.
    let center: *mut AnyObject = unsafe { msg_send![class, defaultCenter] };
    if center.is_null() {
        return None;
    }
    let locked = subscribe_distributed(center, SCREEN_LOCKED_NOTIFICATION, on_locked)?;
    let Some(unlocked) = subscribe_distributed(center, SCREEN_UNLOCKED_NOTIFICATION, on_unlocked) else {
        // The lock observer would otherwise leak: no owner ever removes it.
        // SAFETY: the token came from this center's subscribe call above.
        let _: () = unsafe { msg_send![center, removeObserver: locked] };
        return None;
    };
    Some((locked, unlocked))
}

fn subscribe_distributed(
    center: *mut AnyObject,
    name: &str,
    handler: impl Fn() + Send + 'static,
) -> Option<*mut AnyObject> {
    let name = NSString::from_str(name);
    let block = RcBlock::new(move |_notification: NonNull<NSNotification>| handler());
    // SAFETY: the center copies the block into the returned observer; the
    // strings outlive the call and the observer is removed in `Drop`.
    let observer: *mut AnyObject = unsafe {
        msg_send![
            center,
            addObserverForName: &*name,
            object: std::ptr::null_mut::<AnyObject>(),
            queue: std::ptr::null_mut::<AnyObject>(),
            usingBlock: &*block,
        ]
    };
    NonNull::new(observer).map(NonNull::as_ptr)
}

/// Global mouse-move monitor (position only, never intercepted). Returns the
/// monitor token; the caller keeps it inside `Subscriptions` via `attach_mouse`.
/// Coordinates are AppKit screen points (origin bottom-left of the main screen).
pub fn subscribe_mouse(on_move: impl Fn(f64, f64) + 'static) -> Option<Retained<AnyObject>> {
    let moved = RcBlock::new(move |_event: NonNull<NSEvent>| {
        let (x, y) = mouse_position();
        on_move(x, y);
    });
    NSEvent::addGlobalMonitorForEventsMatchingMask_handler(NSEventMask::MouseMoved, &moved)
}

/// Current pointer in AppKit screen points. Sample on the main thread.
pub fn mouse_position() -> (f64, f64) {
    let point = NSEvent::mouseLocation();
    (point.x, point.y)
}

/// Position-only press signals (mouse down and key down): coordinates only,
/// never key text. Gated by the reader to the current source app and never
/// gloss's own window, so a click/typing into the same field closes the
/// compact even when the selection did not change.
pub fn subscribe_presses(
    on_mouse_down: impl Fn(f64, f64) + 'static,
    on_key_down: impl Fn() + 'static,
) -> Option<(Retained<AnyObject>, Retained<AnyObject>)> {
    let down = RcBlock::new(move |_event: NonNull<NSEvent>| {
        let point = NSEvent::mouseLocation();
        on_mouse_down(point.x, point.y);
    });
    let keys = RcBlock::new(move |_event: NonNull<NSEvent>| {
        on_key_down();
    });
    let mouse = NSEvent::addGlobalMonitorForEventsMatchingMask_handler(NSEventMask::LeftMouseDown, &down)?;
    let Some(key) = NSEvent::addGlobalMonitorForEventsMatchingMask_handler(NSEventMask::KeyDown, &keys) else {
        // A partial subscription must not leave the mouse monitor installed.
        unsafe { NSEvent::removeMonitor(&mouse) };
        return None;
    };
    Some((mouse, key))
}

/// Virtual key code of the Escape key on every Mac keyboard layout.
pub const ESCAPE_KEY_CODE: u16 = 53;

/// Whether a key code is the Escape key. Pure, so tests can run it.
pub fn is_escape(key_code: u16) -> bool {
    key_code == ESCAPE_KEY_CODE
}

/// The Escape watch of one badge drag: a global monitor (another app holds
/// the keyboard, the usual case) and a local one (gloss does). Dropping it
/// removes both. Only the key code is compared, never characters or text,
/// and the key still reaches the app in front.
pub struct EscapeWatch {
    global: Option<Retained<AnyObject>>,
    local: Option<Retained<AnyObject>>,
}

/// Starts watching for Escape while the badge is dragged. Main thread only.
pub fn watch_escape(on_escape: impl Fn() + Clone + 'static) -> EscapeWatch {
    let global_escape = on_escape.clone();
    let seen = RcBlock::new(move |event: NonNull<NSEvent>| {
        // SAFETY: the event is valid for the duration of the callback; only
        // its key code is read.
        if is_escape(unsafe { event.as_ref() }.keyCode()) {
            global_escape();
        }
    });
    let global = NSEvent::addGlobalMonitorForEventsMatchingMask_handler(NSEventMask::KeyDown, &seen);
    let own = RcBlock::new(move |event: NonNull<NSEvent>| {
        // SAFETY: as above; the event is handed back unmodified.
        if is_escape(unsafe { event.as_ref() }.keyCode()) {
            on_escape();
        }
        event.as_ptr() as *mut NSEvent
    });
    // SAFETY: the block returns the received event pointer, which is what a
    // local monitor must hand back.
    let local = unsafe { NSEvent::addLocalMonitorForEventsMatchingMask_handler(NSEventMask::KeyDown, &own) };
    EscapeWatch { global, local }
}

impl Drop for EscapeWatch {
    fn drop(&mut self) {
        for monitor in [self.global.take(), self.local.take()].into_iter().flatten() {
            // SAFETY: the monitor is the one AppKit returned above.
            unsafe { NSEvent::removeMonitor(&monitor) };
        }
    }
}

/// Keeps press monitors alive with the other subscriptions.
pub fn attach_presses(
    subscriptions: &mut Subscriptions,
    monitors: Option<(Retained<AnyObject>, Retained<AnyObject>)>,
) {
    subscriptions.presses = monitors;
}

/// Keeps a mouse-move monitor alive with the other subscriptions.
pub fn attach_mouse(subscriptions: &mut Subscriptions, monitor: Option<Retained<AnyObject>>) {
    subscriptions.mouse = monitor;
}

impl Drop for Subscriptions {
    fn drop(&mut self) {
        let center = NSWorkspace::sharedWorkspace().notificationCenter();
        // SAFETY: the observer token is the one the center returned above.
        let observer: &AnyObject = self.activation.as_ref();
        unsafe { center.removeObserver(observer) };
        if let Some(monitor) = self.scroll.take() {
            // SAFETY: the monitor is the one AppKit returned above.
            unsafe { NSEvent::removeMonitor(&monitor) };
        }
        if let Some(monitor) = self.mouse.take() {
            // SAFETY: the monitor is the one AppKit returned above.
            unsafe { NSEvent::removeMonitor(&monitor) };
        }
        if let Some((mouse, key)) = self.presses.take() {
            // SAFETY: the monitors are the ones AppKit returned above.
            unsafe { NSEvent::removeMonitor(&mouse) };
            unsafe { NSEvent::removeMonitor(&key) };
        }
        if let Some(monitor) = self.local_press.take() {
            // SAFETY: the monitor is the one AppKit returned above.
            unsafe { NSEvent::removeMonitor(&monitor) };
        }
        if let Some((locked, unlocked)) = self.security.take()
            && let Some(class) = AnyClass::get(c"NSDistributedNotificationCenter")
        {
            // SAFETY: the tokens came from this center's subscribe calls.
            let center: *mut AnyObject = unsafe { msg_send![class, defaultCenter] };
            for observer in [locked, unlocked] {
                if !observer.is_null() {
                    let _: () = unsafe { msg_send![center, removeObserver: observer] };
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Subscriptions, is_escape};

    #[test]
    fn security_notification_names_are_the_system_ones() {
        assert_eq!(Subscriptions::security_change_from_name("com.apple.screenIsLocked"), Some(true));
        assert_eq!(Subscriptions::security_change_from_name("com.apple.screenIsUnlocked"), Some(false));
        assert_eq!(Subscriptions::security_change_from_name("something-else"), None);
    }

    #[test]
    fn only_the_escape_key_cancels_a_badge_drag() {
        assert!(is_escape(53));
        // Return, Space, Delete and a letter never cancel.
        for other in [36u16, 49, 51, 0] {
            assert!(!is_escape(other), "{other}");
        }
    }
}
