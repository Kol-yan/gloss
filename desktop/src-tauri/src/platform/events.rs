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

/// Installed subscriptions; dropping them removes all five.
pub struct Subscriptions {
    activation: Retained<ProtocolObject<dyn NSObjectProtocol>>,
    scroll: Option<Retained<AnyObject>>,
    mouse: Option<Retained<AnyObject>>,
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
    let scrolled = RcBlock::new(move |_event: NonNull<NSEvent>| on_scroll());
    let scroll = NSEvent::addGlobalMonitorForEventsMatchingMask_handler(NSEventMask::ScrollWheel, &scrolled);
    let security = subscribe_security(on_locked, on_unlocked);
    Subscriptions { activation, scroll, mouse: None, security }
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
        let point = NSEvent::mouseLocation();
        on_move(point.x, point.y);
    });
    NSEvent::addGlobalMonitorForEventsMatchingMask_handler(NSEventMask::MouseMoved, &moved)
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
    use super::Subscriptions;

    #[test]
    fn security_notification_names_are_the_system_ones() {
        assert_eq!(Subscriptions::security_change_from_name("com.apple.screenIsLocked"), Some(true));
        assert_eq!(Subscriptions::security_change_from_name("com.apple.screenIsUnlocked"), Some(false));
        assert_eq!(Subscriptions::security_change_from_name("something-else"), None);
    }
}
