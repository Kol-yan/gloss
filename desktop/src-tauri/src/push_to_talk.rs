//! Physical modifier tracking and native Escape/sleep cancellation.

use tauri::AppHandle;

use crate::dictation;
use crate::settings::{RIGHT_COMMAND_DICTATION, RIGHT_CONTROL_DICTATION, RIGHT_OPTION_DICTATION};

pub const RIGHT_COMMAND_KEYCODE: u16 = 54;
pub const RIGHT_OPTION_KEYCODE: u16 = 61;
pub const RIGHT_CONTROL_KEYCODE: u16 = 62;
const ESCAPE_KEYCODE: u16 = 53;
const MODIFIER_KEYCODES: [u16; 10] = [54, 55, 56, 57, 58, 59, 60, 61, 62, 63];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Transition {
    Pressed,
    Released,
    Chord,
    Ignored,
}

/// Uses the event's physical key state so a left modifier cannot impersonate
/// the configured right-side key when both sides share one modifier flag.
pub fn modifier_transition(
    target_keycode: Option<u16>,
    keycode: u16,
    key_down: bool,
    other_modifier_down: bool,
    last_target_down: bool,
) -> (Transition, bool) {
    let Some(target_keycode) = target_keycode else { return (Transition::Ignored, last_target_down) };
    if keycode == target_keycode {
        if last_target_down == key_down {
            return (Transition::Ignored, last_target_down);
        }
        let transition = if key_down {
            if other_modifier_down { Transition::Chord } else { Transition::Pressed }
        } else {
            Transition::Released
        };
        (transition, key_down)
    } else if key_down && last_target_down {
        (Transition::Chord, last_target_down)
    } else {
        (Transition::Ignored, last_target_down)
    }
}

pub fn dedicated_keycode(accelerator: &str) -> Option<u16> {
    let accelerator = accelerator.trim();
    if accelerator.eq_ignore_ascii_case(RIGHT_COMMAND_DICTATION) {
        Some(RIGHT_COMMAND_KEYCODE)
    } else if accelerator.eq_ignore_ascii_case(RIGHT_OPTION_DICTATION) {
        Some(RIGHT_OPTION_KEYCODE)
    } else if accelerator.eq_ignore_ascii_case(RIGHT_CONTROL_DICTATION) {
        Some(RIGHT_CONTROL_KEYCODE)
    } else {
        None
    }
}

pub fn key_event_is_modifier_chord(target_down: bool, keycode: u16) -> bool {
    target_down && !MODIFIER_KEYCODES.contains(&keycode)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum MonitorState {
    On,
    Off,
}

static STATE: std::sync::Mutex<MonitorState> = std::sync::Mutex::new(MonitorState::Off);

pub fn state() -> MonitorState {
    *STATE.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn set_state(next: MonitorState) {
    *STATE.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = next;
}

#[cfg(target_os = "macos")]
thread_local! {
    static MONITOR: std::cell::RefCell<Option<macos::Installed>> = const { std::cell::RefCell::new(None) };
}

/// Keeps the native keyboard lifecycle monitor installed and selects the
/// right-side modifier (or no modifier for a regular global shortcut).
pub fn start(app: &AppHandle, accelerator: &str) -> Result<(), String> {
    let keycode = dedicated_keycode(accelerator);
    #[cfg(target_os = "macos")]
    {
        macos::set_app(app.clone());
        let installed = MONITOR.with(|monitor| monitor.borrow().is_some());
        if !installed {
            let native = macos::install(app.clone()).ok_or_else(|| {
                "The keyboard monitor could not be started. Check gloss's Accessibility permission.".to_string()
            })?;
            MONITOR.with(|monitor| *monitor.borrow_mut() = Some(native));
        }
        macos::set_target(keycode);
        set_state(if keycode.is_some() { MonitorState::On } else { MonitorState::Off });
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        if keycode.is_some() {
            return Err("Right-side modifier shortcuts are available on macOS only.".into());
        }
        set_state(MonitorState::Off);
        Ok(())
    }
}

/// Disables modifier dictation while key registration is suspended. Escape
/// and system-sleep cancellation remain active for any current take.
pub fn stop() {
    #[cfg(target_os = "macos")]
    macos::set_target(None);
    set_state(MonitorState::Off);
}

/// Removes native monitors so a later permission grant installs fresh ones.
pub fn reset() {
    #[cfg(target_os = "macos")]
    {
        macos::set_target(None);
        MONITOR.with(|monitor| *monitor.borrow_mut() = None);
    }
    set_state(MonitorState::Off);
}

/// Reinstalls the native monitors after Accessibility changes while gloss runs.
pub fn restart(app: &AppHandle, accelerator: &str) -> Result<(), String> {
    reset();
    start(app, accelerator)
}

#[cfg(target_os = "macos")]
mod macos {
    use std::cell::Cell;
    use std::ptr::NonNull;
    use std::sync::OnceLock;

    use block2::RcBlock;
    use objc2::{ClassType, MainThreadOnly, define_class, msg_send, rc::Retained, runtime::AnyObject, sel};
    use objc2_app_kit::{
        NSEvent, NSEventMask, NSEventType, NSWorkspace, NSWorkspaceDidWakeNotification,
        NSWorkspaceWillSleepNotification,
    };
    use objc2_core_graphics::{CGEventSource, CGEventSourceStateID};
    use objc2_foundation::{NSNotification, NSNotificationCenter, NSObject, NSObjectProtocol};
    use tauri::{AppHandle, Manager};

    use super::{ESCAPE_KEYCODE, MODIFIER_KEYCODES, Transition, key_event_is_modifier_chord, modifier_transition};

    thread_local! {
        static TARGET_KEYCODE: Cell<Option<u16>> = const { Cell::new(None) };
        static TARGET_DOWN: Cell<bool> = const { Cell::new(false) };
    }

    static ACTIVE_APP: OnceLock<AppHandle> = OnceLock::new();

    define_class!(
        #[unsafe(super(NSObject))]
        #[name = "GlossDictationSleepObserver"]
        #[thread_kind = MainThreadOnly]
        struct SleepObserver;

        unsafe impl NSObjectProtocol for SleepObserver {}

        impl SleepObserver {
            #[unsafe(method(glossWillSleep:))]
            fn will_sleep(&self, _notification: Option<&NSNotification>) {
                cancel_for_power_transition();
            }

            #[unsafe(method(glossDidWake:))]
            fn did_wake(&self, _notification: Option<&NSNotification>) {
                cancel_for_power_transition();
            }
        }
    );

    pub struct Installed {
        global_monitor: Retained<AnyObject>,
        local_monitor: Retained<AnyObject>,
        notification_center: Retained<NSNotificationCenter>,
        _sleep_observer: Retained<SleepObserver>,
        _global_block: Box<dyn Fn(NonNull<NSEvent>)>,
        _local_block: Box<dyn Fn(NonNull<NSEvent>) -> *mut NSEvent>,
    }

    pub fn set_app(app: AppHandle) {
        let _ = ACTIVE_APP.set(app);
    }

    pub fn set_target(keycode: Option<u16>) {
        TARGET_KEYCODE.with(|target| target.set(keycode));
        TARGET_DOWN.with(|down| down.set(false));
    }

    pub fn install(app: AppHandle) -> Option<Installed> {
        set_app(app.clone());
        let events = NSEventMask::KeyDown | NSEventMask::FlagsChanged;
        let global_app = app.clone();
        let global_block = RcBlock::new(move |event: NonNull<NSEvent>| {
            // SAFETY: the monitor supplies a live event for this callback.
            handle_event(&global_app, unsafe { event.as_ref() });
        });
        let global_monitor = NSEvent::addGlobalMonitorForEventsMatchingMask_handler(events, &global_block)?;

        let local_app = app;
        let local_block = RcBlock::new(move |event: NonNull<NSEvent>| {
            // SAFETY: the monitor supplies a live event for this callback.
            handle_event(&local_app, unsafe { event.as_ref() });
            event.as_ptr()
        });
        // The local monitor observes Escape without consuming it or changing focus.
        let Some(local_monitor) =
            (unsafe { NSEvent::addLocalMonitorForEventsMatchingMask_handler(events, &local_block) })
        else {
            // SAFETY: this token was returned by the matching install call.
            unsafe { NSEvent::removeMonitor(&global_monitor) };
            return None;
        };

        let workspace = NSWorkspace::sharedWorkspace();
        let notification_center = workspace.notificationCenter();
        // NSWorkspace notifications run on AppKit's main thread. The observer
        // is retained alongside the event monitors for the app's lifetime.
        let observer: Retained<SleepObserver> = unsafe { msg_send![SleepObserver::class(), new] };
        // SAFETY: the observer implements both selectors and is retained below.
        unsafe {
            notification_center.addObserver_selector_name_object(
                &*observer,
                sel!(glossWillSleep:),
                Some(NSWorkspaceWillSleepNotification),
                None,
            );
            notification_center.addObserver_selector_name_object(
                &*observer,
                sel!(glossDidWake:),
                Some(NSWorkspaceDidWakeNotification),
                None,
            );
        }

        Some(Installed {
            global_monitor,
            local_monitor,
            notification_center,
            _sleep_observer: observer,
            _global_block: Box::new(move |event| global_block.call((event,))),
            _local_block: Box::new(move |event| local_block.call((event,))),
        })
    }

    fn handle_event(app: &AppHandle, event: &NSEvent) {
        match event.r#type() {
            NSEventType::KeyDown => {
                let keycode = event.keyCode();
                if keycode == ESCAPE_KEYCODE {
                    super::dictation::cancel(app);
                    return;
                }
                if TARGET_KEYCODE.with(Cell::get).is_some_and(|target| {
                    key_event_is_modifier_chord(
                        CGEventSource::key_state(CGEventSourceStateID::HIDSystemState, target),
                        keycode,
                    )
                }) && !own_window_focused(app)
                {
                    super::dictation::on_chord(app);
                }
            }
            NSEventType::FlagsChanged => handle_modifier_event(app, event),
            _ => {}
        }
    }

    fn handle_modifier_event(app: &AppHandle, event: &NSEvent) {
        let target = TARGET_KEYCODE.with(Cell::get);
        let keycode = event.keyCode();
        if !MODIFIER_KEYCODES.contains(&keycode) {
            return;
        }
        let key_down = CGEventSource::key_state(CGEventSourceStateID::HIDSystemState, keycode);
        let other_down = target.is_some_and(|target| {
            MODIFIER_KEYCODES
                .iter()
                .copied()
                .filter(|candidate| *candidate != target)
                .any(|candidate| CGEventSource::key_state(CGEventSourceStateID::HIDSystemState, candidate))
        });
        let (transition, next_down) =
            modifier_transition(target, keycode, key_down, other_down, TARGET_DOWN.with(Cell::get));
        TARGET_DOWN.with(|last| last.set(next_down));
        let own_window = own_window_focused(app);
        match transition {
            Transition::Pressed if own_window => super::dictation::on_press_with_chord(app, true),
            Transition::Pressed => super::dictation::on_press_with_chord(app, false),
            Transition::Chord if keycode == target.unwrap_or_default() => {
                super::dictation::on_press_with_chord(app, true)
            }
            Transition::Chord => super::dictation::on_chord(app),
            Transition::Released if own_window => {
                super::dictation::cancel(app);
                super::dictation::on_release(app);
            }
            Transition::Released => super::dictation::on_release(app),
            Transition::Ignored => {}
        }
    }

    fn own_window_focused(app: &AppHandle) -> bool {
        app.webview_windows().values().any(|window| window.is_focused().unwrap_or(false))
    }

    fn cancel_for_power_transition() {
        TARGET_DOWN.with(|down| down.set(false));
        if let Some(app) = ACTIVE_APP.get() {
            super::dictation::cancel(app);
        }
    }

    impl Drop for Installed {
        fn drop(&mut self) {
            // SAFETY: these tokens were returned by their matching install calls.
            unsafe {
                NSEvent::removeMonitor(&self.global_monitor);
                NSEvent::removeMonitor(&self.local_monitor);
                self.notification_center.removeObserver(&*self._sleep_observer);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_physical_right_key_starts_and_releases() {
        let mut down = false;
        let (transition, next) = modifier_transition(Some(RIGHT_COMMAND_KEYCODE), 55, true, false, down);
        assert_eq!(transition, Transition::Ignored);
        down = next;
        let (transition, next) =
            modifier_transition(Some(RIGHT_COMMAND_KEYCODE), RIGHT_COMMAND_KEYCODE, true, false, down);
        assert_eq!(transition, Transition::Pressed);
        down = next;
        let (transition, next) =
            modifier_transition(Some(RIGHT_COMMAND_KEYCODE), RIGHT_COMMAND_KEYCODE, true, false, down);
        assert_eq!(transition, Transition::Ignored);
        down = next;
        let (transition, next) =
            modifier_transition(Some(RIGHT_COMMAND_KEYCODE), RIGHT_COMMAND_KEYCODE, false, false, down);
        assert_eq!(transition, Transition::Released);
        down = next;
        let (transition, next) =
            modifier_transition(Some(RIGHT_COMMAND_KEYCODE), RIGHT_COMMAND_KEYCODE, false, false, down);
        assert_eq!(transition, Transition::Ignored);
        assert!(!next);
    }

    #[test]
    fn two_same_modifiers_keep_the_right_key_state_independent() {
        let (left, right_down) = modifier_transition(Some(RIGHT_COMMAND_KEYCODE), 55, true, false, false);
        assert_eq!(left, Transition::Ignored);
        let (right, right_down) =
            modifier_transition(Some(RIGHT_COMMAND_KEYCODE), RIGHT_COMMAND_KEYCODE, true, true, right_down);
        assert_eq!(
            right,
            Transition::Chord,
            "the right key is physically down even though the shared Command flag was already set by the left key"
        );
        assert!(right_down);
        let (release, right_down) =
            modifier_transition(Some(RIGHT_COMMAND_KEYCODE), RIGHT_COMMAND_KEYCODE, false, true, right_down);
        assert_eq!(release, Transition::Released, "release of right Command is seen while left Command remains held");
        assert!(!right_down);
    }

    #[test]
    fn pressing_the_other_same_modifier_while_right_is_held_is_a_chord_not_a_release() {
        let (press, right_down) =
            modifier_transition(Some(RIGHT_OPTION_KEYCODE), RIGHT_OPTION_KEYCODE, true, false, false);
        assert_eq!(press, Transition::Pressed);
        let (chord, right_down) = modifier_transition(Some(RIGHT_OPTION_KEYCODE), 58, true, true, right_down);
        assert_eq!(chord, Transition::Chord);
        let (release, right_down) =
            modifier_transition(Some(RIGHT_OPTION_KEYCODE), RIGHT_OPTION_KEYCODE, false, true, right_down);
        assert_eq!(release, Transition::Released);
        assert!(!right_down);
    }

    #[test]
    fn the_three_supported_physical_modifiers_are_recognized() {
        assert_eq!(dedicated_keycode(RIGHT_COMMAND_DICTATION), Some(RIGHT_COMMAND_KEYCODE));
        assert_eq!(dedicated_keycode(RIGHT_OPTION_DICTATION), Some(RIGHT_OPTION_KEYCODE));
        assert_eq!(dedicated_keycode(RIGHT_CONTROL_DICTATION), Some(RIGHT_CONTROL_KEYCODE));
        assert_eq!(dedicated_keycode("Control+Alt+D"), None);
    }

    #[test]
    fn right_command_plus_letter_is_a_chord_not_a_dictation_press() {
        assert!(key_event_is_modifier_chord(true, 0), "ANSI A while right Command is down suppresses dictation");
        assert!(!key_event_is_modifier_chord(false, 0));
        assert!(!key_event_is_modifier_chord(true, RIGHT_COMMAND_KEYCODE));
    }
}
