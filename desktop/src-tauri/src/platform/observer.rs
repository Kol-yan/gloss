//! macOS Accessibility observer of the frontmost app's focus.
//!
//! The app watches two notifications: the focus moving to another element and
//! the focused element's text changing. The callback hands plain data to the
//! closure, so the checking logic never touches AppKit types.

use std::ptr::NonNull;

use objc2_application_services::{AXError, AXObserver, AXUIElement};
use objc2_core_foundation::{CFRetained, CFRunLoop, CFRunLoopSource, CFString, kCFRunLoopCommonModes};

/// Which notification arrived.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Notice {
    FocusChanged,
    ValueChanged,
}

impl Notice {
    /// The SDK notification value (`AXNotificationConstants.h`): the
    /// `kAX…Notification` constants expand to these strings, without a
    /// `Notification` suffix. Subscribing to the suffixed names silently
    /// receives nothing.
    pub fn notification_name(self) -> &'static str {
        match self {
            Notice::FocusChanged => "AXFocusedUIElementChanged",
            Notice::ValueChanged => "AXValueChanged",
        }
    }

    fn from_notification_name(name: &str) -> Option<Notice> {
        match name {
            "AXFocusedUIElementChanged" => Some(Notice::FocusChanged),
            "AXValueChanged" => Some(Notice::ValueChanged),
            _ => None,
        }
    }
}

/// One installed observer for one application process.
pub struct Observation {
    observer: CFRetained<AXObserver>,
    run_loop_source: CFRetained<CFRunLoopSource>,
    context: *mut std::ffi::c_void,
}

// The observer is only touched on the main thread where it was created.
unsafe impl Send for Observation {}

/// Starts observing `pid`'s focus and value changes on the main run loop.
/// `handler` runs on the main thread.
pub fn observe(pid: i32, handler: impl Fn(Notice) + Send + 'static) -> Option<Observation> {
    let context = Box::into_raw(Box::new(Context { handler: Box::new(handler) })) as *mut std::ffi::c_void;
    let mut out: *mut AXObserver = std::ptr::null_mut();
    // SAFETY: `out` is a valid pointer for the created observer; the callback
    // and its refcon stay alive until the observer is released below.
    let status = unsafe { AXObserver::create(pid, Some(callback), NonNull::from(&mut out)) };
    if status != AXError::Success {
        // SAFETY: the context was not handed to an observer.
        drop(unsafe { Box::from_raw(context.cast::<Context>()) });
        return None;
    }
    let observer = unsafe { CFRetained::from_raw(NonNull::new(out)?) };
    // SAFETY: the observer, element and notification strings outlive the calls;
    // the refcon box is freed when the observation is dropped below.
    let run_loop_source = unsafe {
        let application = AXUIElement::new_application(pid);
        let focus = CFString::from_static_str(Notice::FocusChanged.notification_name());
        let value = CFString::from_static_str(Notice::ValueChanged.notification_name());
        if observer.add_notification(&application, &focus, context) != AXError::Success {
            drop(Box::from_raw(context.cast::<Context>()));
            return None;
        }
        if observer.add_notification(&application, &value, context) != AXError::Success {
            let _ = observer.remove_notification(&application, &focus);
            drop(Box::from_raw(context.cast::<Context>()));
            return None;
        }
        observer.run_loop_source()
    };
    let modes = unsafe { kCFRunLoopCommonModes };
    CFRunLoop::main()?.add_source(Some(&run_loop_source), modes);
    Some(Observation { observer, run_loop_source, context })
}

impl Drop for Observation {
    fn drop(&mut self) {
        let modes = unsafe { kCFRunLoopCommonModes };
        if let Some(run_loop) = CFRunLoop::main() {
            run_loop.remove_source(Some(&self.run_loop_source), modes);
        }
        // Free the callback context handed to the observer in `observe`.
        drop(unsafe { Box::from_raw(self.context.cast::<Context>()) });
        let _ = self.observer.clone();
    }
}

struct Context {
    handler: Box<dyn Fn(Notice) + Send>,
}

extern "C-unwind" fn callback(
    _observer: NonNull<AXObserver>,
    _element: NonNull<AXUIElement>,
    notification: NonNull<CFString>,
    refcon: *mut std::ffi::c_void,
) {
    if refcon.is_null() {
        return;
    }
    // SAFETY: the refcon is the box created in `observe`, still owned there.
    let context = unsafe { &*(refcon.cast::<Context>()) };
    // SAFETY: the notification name is a live string for the call.
    let name = unsafe { notification.as_ref() }.to_string();
    let Some(notice) = Notice::from_notification_name(name.as_str()) else {
        return;
    };
    (context.handler)(notice);
}

#[cfg(test)]
mod tests {
    use super::Notice;

    #[test]
    fn subscriptions_use_the_sdk_notification_names() {
        assert_eq!(Notice::FocusChanged.notification_name(), "AXFocusedUIElementChanged");
        assert_eq!(Notice::ValueChanged.notification_name(), "AXValueChanged");
        assert_eq!(
            Notice::from_notification_name("AXFocusedUIElementChanged"),
            Some(Notice::FocusChanged)
        );
        assert_eq!(
            Notice::from_notification_name("AXValueChanged"),
            Some(Notice::ValueChanged)
        );
        // The suffixed names the observer used before never arrive.
        assert_eq!(
            Notice::from_notification_name("AXFocusedUIElementChangedNotification"),
            None
        );
        assert_eq!(Notice::from_notification_name("AXValueChangedNotification"), None);
    }
}
