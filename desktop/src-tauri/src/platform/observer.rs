//! macOS Accessibility observer of the frontmost app.
//!
//! The app watches the focus moving to another element, the focused text
//! changing, the caret moving, windows moving or resizing, elements going
//! away and the app leaving the front. The callback hands plain data to the
//! closure, so the checking logic never touches AppKit types.

use std::ptr::NonNull;

use objc2_application_services::{AXError, AXObserver, AXUIElement};
use objc2_core_foundation::{CFRetained, CFRunLoop, CFRunLoopSource, CFString, kCFRunLoopCommonModes};

/// Which notification arrived.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Notice {
    FocusChanged,
    ValueChanged,
    SelectionChanged,
    WindowMoved,
    WindowResized,
    ElementDestroyed,
    AppDeactivated,
}

impl Notice {
    /// Every notification the reader subscribes to.
    pub const ALL: [Notice; 7] = [
        Notice::FocusChanged,
        Notice::ValueChanged,
        Notice::SelectionChanged,
        Notice::WindowMoved,
        Notice::WindowResized,
        Notice::ElementDestroyed,
        Notice::AppDeactivated,
    ];

    /// The SDK notification value (`AXNotificationConstants.h`): the
    /// `kAX…Notification` constants expand to these strings, without a
    /// `Notification` suffix. Subscribing to the suffixed names silently
    /// receives nothing.
    pub fn notification_name(self) -> &'static str {
        match self {
            Notice::FocusChanged => "AXFocusedUIElementChanged",
            Notice::ValueChanged => "AXValueChanged",
            Notice::SelectionChanged => "AXSelectedTextChanged",
            Notice::WindowMoved => "AXWindowMoved",
            Notice::WindowResized => "AXWindowResized",
            Notice::ElementDestroyed => "AXUIElementDestroyed",
            Notice::AppDeactivated => "AXApplicationDeactivated",
        }
    }

    fn from_notification_name(name: &str) -> Option<Notice> {
        Notice::ALL.into_iter().find(|notice| notice.notification_name() == name)
    }

    /// Focus and text changes are required: without them there is nothing to
    /// read. The others only make lines follow the window sooner.
    fn required(self) -> bool {
        matches!(self, Notice::FocusChanged | Notice::ValueChanged)
    }
}

/// A retained AX notification subject. It answers identity comparisons only.
pub(crate) enum NoticeElement {
    Native(NoticeHandle),
    #[cfg(test)]
    TestField(u64),
}

pub(crate) struct NoticeHandle(CFRetained<AXUIElement>);

// SAFETY: the callback hands off an owned CF reference and the reader uses
// it only with CFEqual. No AX attribute is requested through this handle.
unsafe impl Send for NoticeHandle {}

impl NoticeElement {
    pub(crate) fn matches_field(&self, token: u64) -> Option<bool> {
        match self {
            Self::Native(handle) => super::macos::matches_registered_element(token, &handle.0),
            #[cfg(test)]
            Self::TestField(event_token) => Some(*event_token == token),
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

/// Starts observing `pid` on the main run loop. `handler` runs on the main
/// thread and should only hand the notice on.
pub(crate) fn observe(pid: i32, handler: impl Fn(Notice, NoticeElement) + Send + 'static) -> Option<Observation> {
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
        let mut added = Vec::new();
        for notice in Notice::ALL {
            let name = CFString::from_static_str(notice.notification_name());
            let status = observer.add_notification(&application, &name, context);
            // An app that is already observed for this notice still sends it.
            if status == AXError::Success || status == AXError::NotificationAlreadyRegistered {
                added.push(name);
            } else if notice.required() {
                for name in &added {
                    let _ = observer.remove_notification(&application, name);
                }
                drop(Box::from_raw(context.cast::<Context>()));
                return None;
            } else {
                log::info!("[gloss] as-you-type: pid {pid} does not send {}", notice.notification_name());
            }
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
    handler: Box<dyn Fn(Notice, NoticeElement) + Send>,
}

extern "C-unwind" fn callback(
    _observer: NonNull<AXObserver>,
    element: NonNull<AXUIElement>,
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
    // SAFETY: AX lends the subject for this callback. Retain it before
    // handing it to the reader so the queued comparison stays valid.
    let element = unsafe { CFRetained::retain(element) };
    (context.handler)(notice, NoticeElement::Native(NoticeHandle(element)));
}

#[cfg(test)]
mod tests {
    use super::Notice;

    #[test]
    fn subscriptions_use_the_sdk_notification_names() {
        assert_eq!(Notice::FocusChanged.notification_name(), "AXFocusedUIElementChanged");
        assert_eq!(Notice::ValueChanged.notification_name(), "AXValueChanged");
        assert_eq!(Notice::SelectionChanged.notification_name(), "AXSelectedTextChanged");
        assert_eq!(Notice::WindowMoved.notification_name(), "AXWindowMoved");
        assert_eq!(Notice::WindowResized.notification_name(), "AXWindowResized");
        assert_eq!(Notice::ElementDestroyed.notification_name(), "AXUIElementDestroyed");
        assert_eq!(Notice::AppDeactivated.notification_name(), "AXApplicationDeactivated");
        for notice in Notice::ALL {
            assert_eq!(Notice::from_notification_name(notice.notification_name()), Some(notice));
            // The suffixed names the observer once used never arrive.
            let suffixed = format!("{}Notification", notice.notification_name());
            assert_eq!(Notice::from_notification_name(&suffixed), None);
        }
    }

    #[test]
    fn only_focus_and_text_changes_are_required() {
        let required: Vec<_> = Notice::ALL.into_iter().filter(|notice| notice.required()).collect();
        assert_eq!(required, vec![Notice::FocusChanged, Notice::ValueChanged]);
    }
}
