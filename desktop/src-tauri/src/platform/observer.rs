//! macOS Accessibility observer of the frontmost app.
//!
//! The app watches the focus moving to another element, the focused text
//! changing, the caret moving, windows moving or resizing, elements going
//! away and the app leaving the front. The callback hands plain data to the
//! closure, so the checking logic never touches AppKit types.

use std::mem::ManuallyDrop;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::ptr::NonNull;

use objc2::MainThreadMarker;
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

    /// A focus notice is necessary to attach the value observer to the field.
    fn required(self) -> bool {
        self == Notice::FocusChanged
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

/// Compare the AX elements held by two live leases, even if their tokens differ.
pub(crate) fn same_field_element(left: u64, right: u64) -> Option<bool> {
    let left = super::macos::element_for(left)?;
    super::macos::matches_registered_element(right, &left)
}

/// One installed observer for one application process.
pub struct Observation {
    observer: ManuallyDrop<CFRetained<AXObserver>>,
    run_loop_source: CFRetained<CFRunLoopSource>,
    context: *mut std::ffi::c_void,
    value_target: Option<CFRetained<AXUIElement>>,
}

// The reader owns subscription changes. Only delivery and teardown use the
// main run loop, and the refcon is immutable until the run loop detaches it.
// A drop on another thread never frees the refcon, see `tear_down`.
unsafe impl Send for Observation {}

impl Observation {
    /// An application-level subscription can succeed without delivering all
    /// of its field's notifications. Also subscribe on the current field.
    pub(crate) fn set_value_target(&mut self, token: Option<u64>) {
        let target = token.and_then(super::macos::element_for);
        if self.value_target.as_deref() == target.as_deref() {
            return;
        }
        let name = CFString::from_static_str(Notice::ValueChanged.notification_name());
        if let Some(old) = self.value_target.take() {
            // SAFETY: the observer and the registered element are retained.
            let _ = unsafe { self.observer.remove_notification(&old, &name) };
        }
        if let Some(target) = target {
            // SAFETY: the refcon lives until the observation is torn down.
            let status = unsafe { self.observer.add_notification(&target, &name, self.context) };
            if !matches!(status, AXError::Success | AXError::NotificationAlreadyRegistered) {
                log::debug!("[gloss] as-you-type: focused field does not send AXValueChanged ({status:?})");
            }
            // Remember a permanently unsupported element too, so unrelated
            // app notices cannot drive a new registration on every refresh.
            if status != AXError::CannotComplete {
                self.value_target = Some(target);
            }
        }
    }
}

/// Bound for the first subscription. The reader asks an app that does not
/// answer again later, so one attempt must not hold it for the system's
/// default of several seconds.
const FIRST_ANSWER_TIMEOUT: f32 = 1.0;

/// Starts observing `pid`. `handler` runs on the main run loop and only
/// hands the notice on.
pub(crate) fn observe(pid: i32, handler: impl Fn(Notice, NoticeElement) + Send + 'static) -> Option<Observation> {
    let run_loop = CFRunLoop::main()?;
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
    let Some(out) = NonNull::new(out) else {
        // SAFETY: no live observer holds the context.
        drop(unsafe { Box::from_raw(context.cast::<Context>()) });
        return None;
    };
    let observer = unsafe { CFRetained::from_raw(out) };
    // SAFETY: the observer, element and notification strings outlive the calls;
    // the refcon box is freed when the observation is dropped below.
    let run_loop_source = unsafe {
        let application = AXUIElement::new_application(pid);
        let _ = application.set_messaging_timeout(FIRST_ANSWER_TIMEOUT);
        let mut added = Vec::new();
        for notice in Notice::ALL {
            let name = CFString::from_static_str(notice.notification_name());
            let status = observer.add_notification(&application, &name, context);
            // An app that is already observed for this notice still sends it.
            if status == AXError::Success || status == AXError::NotificationAlreadyRegistered {
                added.push(name);
                if notice.required() {
                    // The app answers: the rest gets the system default again.
                    let _ = application.set_messaging_timeout(0.0);
                }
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
    run_loop.add_source(Some(&run_loop_source), modes);
    Some(Observation { observer: ManuallyDrop::new(observer), run_loop_source, context, value_target: None })
}

impl Drop for Observation {
    fn drop(&mut self) {
        self.tear_down(MainThreadMarker::new().is_some());
    }
}

impl Observation {
    /// The callback runs on the main thread, so only there it is certain that
    /// no call is using the context. The reader hands an old observation to
    /// the main thread, but the app may be quitting or the reader may have
    /// panicked: then the source is only detached, and the observer and its
    /// context stay allocated. A few lost bytes are better than a crash.
    fn tear_down(&mut self, on_main_thread: bool) {
        let modes = unsafe { kCFRunLoopCommonModes };
        if let Some(run_loop) = CFRunLoop::main() {
            run_loop.remove_source(Some(&self.run_loop_source), modes);
        }
        if !on_main_thread {
            log::debug!("[gloss] as-you-type: an observer was let go outside the main thread");
            return;
        }
        // SAFETY: called once, from `drop`. The source is detached and no
        // callback can be running, so nothing uses the observer or the box
        // that `observe` made.
        unsafe {
            ManuallyDrop::drop(&mut self.observer);
            drop(Box::from_raw(self.context.cast::<Context>()));
        }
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
    // A panic must not unwind through the system's run loop. The panic hook
    // has already logged where it happened.
    let _ = catch_unwind(AssertUnwindSafe(|| {
        (context.handler)(notice, NoticeElement::Native(NoticeHandle(element)));
    }));
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;

    fn context(handler: impl Fn(Notice, NoticeElement) + Send + 'static) -> *mut std::ffi::c_void {
        Box::into_raw(Box::new(Context { handler: Box::new(handler) })).cast()
    }

    /// An observer of this test process, attached to the main run loop the
    /// way `observe` does it, without a subscription.
    fn observation(context: *mut std::ffi::c_void) -> Observation {
        let mut out: *mut AXObserver = std::ptr::null_mut();
        // SAFETY: as in `observe`.
        let status = unsafe { AXObserver::create(std::process::id() as i32, Some(callback), NonNull::from(&mut out)) };
        assert_eq!(status, AXError::Success);
        let observer = unsafe { CFRetained::from_raw(NonNull::new(out).expect("an observer")) };
        let run_loop_source = unsafe { observer.run_loop_source() };
        let modes = unsafe { kCFRunLoopCommonModes };
        CFRunLoop::main().expect("a main run loop").add_source(Some(&run_loop_source), modes);
        Observation { observer: ManuallyDrop::new(observer), run_loop_source, context, value_target: None }
    }

    /// Tests run outside the main thread, like the reader thread.
    #[test]
    fn a_drop_outside_the_main_thread_keeps_what_a_running_callback_uses() {
        assert!(MainThreadMarker::new().is_none());
        let used = Arc::new(());
        let held = Arc::clone(&used);
        let context = context(move |_, _| drop(Arc::clone(&held)));
        let observation = observation(context);
        let source = observation.run_loop_source.clone();
        drop(observation);
        assert_eq!(Arc::strong_count(&used), 2, "the context is still allocated");
        let attached = CFRunLoop::main().unwrap().contains_source(Some(&source), unsafe { kCFRunLoopCommonModes });
        assert!(!attached, "but no new callback can start");
    }

    #[test]
    fn the_main_thread_frees_the_context() {
        let used = Arc::new(());
        let held = Arc::clone(&used);
        let mut observation = ManuallyDrop::new(observation(context(move |_, _| drop(Arc::clone(&held)))));
        observation.tear_down(true);
        assert_eq!(Arc::strong_count(&used), 1);
    }

    #[test]
    fn a_panic_in_the_handler_does_not_unwind_into_the_run_loop() {
        let context = context(|_, _| panic!("a test panic"));
        let observation = observation(context);
        let element = unsafe { AXUIElement::new_application(std::process::id() as i32) };
        let name = CFString::from_static_str(Notice::FocusChanged.notification_name());
        let call = catch_unwind(AssertUnwindSafe(|| {
            callback(NonNull::from(&**observation.observer), NonNull::from(&*element), NonNull::from(&*name), context)
        }));
        assert!(call.is_ok());
    }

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
    fn missing_app_level_value_notifications_do_not_prevent_field_observation() {
        let required: Vec<_> = Notice::ALL.into_iter().filter(|notice| notice.required()).collect();
        assert_eq!(required, vec![Notice::FocusChanged]);
    }
}
