//! AppKit events the field reader needs besides Accessibility: another app
//! coming to the front, and the scroll wheel (Accessibility has no scroll
//! notification). Both are installed on the main thread and only hand a
//! signal on; the global monitor observes and never intercepts events.

use std::ptr::NonNull;

use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, NSObjectProtocol, ProtocolObject};
use objc2_app_kit::{NSEvent, NSEventMask, NSWorkspace, NSWorkspaceDidActivateApplicationNotification};
use objc2_foundation::NSNotification;

/// Installed subscriptions; dropping them removes both.
pub struct Subscriptions {
    activation: Retained<ProtocolObject<dyn NSObjectProtocol>>,
    scroll: Option<Retained<AnyObject>>,
}

/// Calls `on_activate` when any app becomes frontmost and `on_scroll` for
/// every scroll wheel or trackpad scroll over another app. Main thread only.
pub fn subscribe(on_activate: impl Fn() + 'static, on_scroll: impl Fn() + 'static) -> Subscriptions {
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
    Subscriptions { activation, scroll }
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
    }
}
