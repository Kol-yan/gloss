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

const CAPS_LOCK_KEYCODE: u16 = 57;

/// Device-dependent bits (IOKit `NX_DEVICE*KEYMASK`) that macOS puts into the
/// modifier flags of every keyboard event. They tell the left and right keys
/// apart from the event itself. Reading the system-wide key state instead
/// needs Input Monitoring, which gloss does not ask for, and returned "up" for
/// every press, so the right-side dictation key never started.
const DEVICE_MASK_ALL: u64 = 0x01 | 0x02 | 0x04 | 0x08 | 0x10 | 0x20 | 0x40 | 0x2000;

fn device_mask(keycode: u16) -> Option<u64> {
    match keycode {
        54 => Some(0x10),   // right Command
        55 => Some(0x08),   // left Command
        56 => Some(0x02),   // left Shift
        58 => Some(0x20),   // left Option
        59 => Some(0x01),   // left Control
        60 => Some(0x04),   // right Shift
        61 => Some(0x40),   // right Option
        62 => Some(0x2000), // right Control
        _ => None,
    }
}

/// The device-independent flag of the modifier family a key belongs to.
fn family_mask(keycode: u16) -> u64 {
    match keycode {
        54 | 55 => 1 << 20, // Command
        56 | 60 => 1 << 17, // Shift
        58 | 61 => 1 << 19, // Option
        59 | 62 => 1 << 18, // Control
        57 => 1 << 16,      // Caps Lock
        63 => 1 << 23,      // Function
        _ => 0,
    }
}

/// Whether `keycode` is held according to an event's raw modifier flags.
/// Some virtual keyboards and remote sessions send no device bits; then the
/// family flag is the best answer the event can give.
pub fn modifier_down(keycode: u16, flags: u64) -> bool {
    match device_mask(keycode) {
        Some(mask) if flags & DEVICE_MASK_ALL != 0 => flags & mask != 0,
        _ => flags & family_mask(keycode) != 0,
    }
}

/// Whether a modifier other than the target is held. Caps Lock is a toggle,
/// not a held key, so it never turns a press into a chord. Without device
/// bits the target's own family flag cannot tell the two sides apart, so that
/// family is left out rather than reported as a second key.
pub fn other_modifier_down(target: u16, flags: u64) -> bool {
    let has_device_bits = flags & DEVICE_MASK_ALL != 0;
    MODIFIER_KEYCODES
        .iter()
        .copied()
        .filter(|&keycode| keycode != target && keycode != CAPS_LOCK_KEYCODE)
        .filter(|&keycode| has_device_bits || family_mask(keycode) != family_mask(target))
        .any(|keycode| modifier_down(keycode, flags))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum MonitorState {
    On,
    Off,
}

static STATE: std::sync::Mutex<MonitorState> = std::sync::Mutex::new(MonitorState::Off);

/// The physical key the main-thread event handler listens for. This is
/// process-wide on purpose: Tauri command handlers (settings save, shortcut
/// resume) run on worker threads while the NSEvent monitors always deliver on
/// the main thread, so a thread-local target stayed invisible to the handler
/// and Right Control silently stopped working after a settings change.
static TARGET_KEYCODE: std::sync::atomic::AtomicU16 = std::sync::atomic::AtomicU16::new(u16::MAX);
static TARGET_DOWN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Stores the physical key every monitor callback reads, on any thread.
pub fn set_target(keycode: Option<u16>) {
    TARGET_KEYCODE.store(keycode.unwrap_or(u16::MAX), std::sync::atomic::Ordering::SeqCst);
    TARGET_DOWN.store(false, std::sync::atomic::Ordering::SeqCst);
}

/// Returns the physical key the main-thread handler currently listens for.
pub fn target() -> Option<u16> {
    match TARGET_KEYCODE.load(std::sync::atomic::Ordering::SeqCst) {
        u16::MAX => None,
        keycode => Some(keycode),
    }
}

fn target_down() -> bool {
    TARGET_DOWN.load(std::sync::atomic::Ordering::SeqCst)
}

fn set_target_down(down: bool) {
    TARGET_DOWN.store(down, std::sync::atomic::Ordering::SeqCst);
}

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
/// Safe to call from any thread: the install runs on the main thread while
/// the target is a process-wide atomic the event handler always sees.
pub fn start(app: &AppHandle, accelerator: &str) -> Result<(), String> {
    let keycode = dedicated_keycode(accelerator);
    #[cfg(target_os = "macos")]
    {
        macos::set_app(app.clone());
        macos::ensure_installed(app)?;
        set_target(keycode);
        set_state(if keycode.is_some() { MonitorState::On } else { MonitorState::Off });
        log::info!("[gloss] dictation key monitor on: target keycode {keycode:?}");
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
    set_target(None);
    set_state(MonitorState::Off);
}

/// Removes native monitors so a later permission grant installs fresh ones.
/// The target is cleared synchronously so the key stops immediately; monitor
/// removal itself is dispatched to the main thread.
pub fn reset() {
    set_target(None);
    #[cfg(target_os = "macos")]
    macos::clear_installed();
    set_state(MonitorState::Off);
}

/// Reinstalls the native monitors after Accessibility changes while gloss runs.
pub fn restart(app: &AppHandle, accelerator: &str) -> Result<(), String> {
    reset();
    start(app, accelerator)
}

#[cfg(target_os = "macos")]
mod macos {
    use std::ptr::NonNull;
    use std::sync::OnceLock;

    use block2::RcBlock;
    use objc2::{ClassType, MainThreadOnly, define_class, msg_send, rc::Retained, runtime::AnyObject, sel};
    use objc2_app_kit::{
        NSEvent, NSEventMask, NSEventType, NSWorkspace, NSWorkspaceDidWakeNotification,
        NSWorkspaceWillSleepNotification,
    };
    use objc2_foundation::{NSNotification, NSNotificationCenter, NSObject, NSObjectProtocol};
    use tauri::{AppHandle, Manager};

    use super::{ESCAPE_KEYCODE, MODIFIER_KEYCODES, Transition, key_event_is_modifier_chord, modifier_transition};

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

    fn is_main_thread() -> bool {
        std::thread::current().name().is_some_and(|name| name == "main")
    }

    /// Installs the monitors on the main thread, where NSEvent delivers.
    /// Tauri commands run on worker threads, so installing there would leave
    /// a monitor the main-thread handler never sees.
    pub fn ensure_installed(app: &AppHandle) -> Result<(), String> {
        if is_main_thread() {
            return install_on_main(app);
        }
        let moved = app.clone();
        let (sender, receiver) = std::sync::mpsc::channel();
        if app
            .run_on_main_thread(move || {
                let _ = sender.send(install_on_main(&moved));
            })
            .is_err()
        {
            return Err("The keyboard monitor could not be started. Check gloss's Accessibility permission.".into());
        }
        receiver.recv().unwrap_or_else(|_| {
            Err("The keyboard monitor could not be started. Check gloss's Accessibility permission.".into())
        })
    }

    fn install_on_main(app: &AppHandle) -> Result<(), String> {
        let installed = super::MONITOR.with(|monitor| monitor.borrow().is_some());
        if installed {
            return Ok(());
        }
        let native = install(app.clone()).ok_or_else(|| {
            "The keyboard monitor could not be started. Check gloss's Accessibility permission.".to_string()
        })?;
        super::MONITOR.with(|monitor| *monitor.borrow_mut() = Some(native));
        Ok(())
    }

    /// Drops the installed monitors on the main thread. The target itself is
    /// cleared separately and synchronously by the caller.
    pub fn clear_installed() {
        if is_main_thread() {
            super::MONITOR.with(|monitor| *monitor.borrow_mut() = None);
            return;
        }
        // The key is already cleared; removal follows on the next main-turn.
        if let Some(app) = ACTIVE_APP.get().cloned() {
            let _ = app.run_on_main_thread(|| {
                super::MONITOR.with(|monitor| *monitor.borrow_mut() = None);
            });
        } else {
            super::MONITOR.with(|monitor| *monitor.borrow_mut() = None);
        }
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
                &observer,
                sel!(glossWillSleep:),
                Some(NSWorkspaceWillSleepNotification),
                None,
            );
            notification_center.addObserver_selector_name_object(
                &observer,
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
                if super::target().is_some()
                    && key_event_is_modifier_chord(super::target_down(), keycode)
                    && !dictation_stays_out(app)
                {
                    super::dictation::on_chord(app);
                }
            }
            NSEventType::FlagsChanged => handle_modifier_event(app, event),
            _ => {}
        }
    }

    fn handle_modifier_event(app: &AppHandle, event: &NSEvent) {
        let target = super::target();
        let keycode = event.keyCode();
        if !MODIFIER_KEYCODES.contains(&keycode) {
            return;
        }
        // The event carries its own modifier state; see `DEVICE_MASK_ALL`.
        let flags = event.modifierFlags().0 as u64;
        let key_down = super::modifier_down(keycode, flags);
        let other_down = target.is_some_and(|target| super::other_modifier_down(target, flags));
        let (transition, next_down) = modifier_transition(target, keycode, key_down, other_down, super::target_down());
        super::set_target_down(next_down);
        if target == Some(keycode) {
            log::info!("[gloss] dictation key event: down {key_down}, flags {flags:#x}, {transition:?}");
        }
        let own_window = dictation_stays_out(app);
        if matches!(transition, Transition::Pressed) {
            log::info!("[gloss] dictation key pressed: target keycode {target:?}");
        }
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

    /// One of gloss's own windows has the keyboard. Only the field of the
    /// first launch that waits for spoken words is meant for dictation.
    fn dictation_stays_out(app: &AppHandle) -> bool {
        app.webview_windows().values().any(|window| window.is_focused().unwrap_or(false))
            && !crate::first_run::takes_dictation(app)
    }

    fn cancel_for_power_transition() {
        super::set_target_down(false);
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
                self.notification_center.removeObserver(&self._sleep_observer);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The target is process-wide, so tests that move it take this lock.
    static TARGET_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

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

    // Raw flags as macOS reports them: family flag, device bit, and the
    // non-coalesced bit 0x100 that most events carry.
    const RIGHT_CONTROL_HELD: u64 = (1 << 18) | 0x2000 | 0x100;
    const LEFT_CONTROL_HELD: u64 = (1 << 18) | 0x01 | 0x100;
    const NOTHING_HELD: u64 = 0x100;

    #[test]
    fn right_control_press_and_release_come_from_the_event_flags() {
        assert!(modifier_down(RIGHT_CONTROL_KEYCODE, RIGHT_CONTROL_HELD));
        assert!(!other_modifier_down(RIGHT_CONTROL_KEYCODE, RIGHT_CONTROL_HELD));
        let (press, down) = modifier_transition(Some(RIGHT_CONTROL_KEYCODE), RIGHT_CONTROL_KEYCODE, true, false, false);
        assert_eq!(press, Transition::Pressed);
        assert!(!modifier_down(RIGHT_CONTROL_KEYCODE, NOTHING_HELD));
        let (release, _) = modifier_transition(Some(RIGHT_CONTROL_KEYCODE), RIGHT_CONTROL_KEYCODE, false, false, down);
        assert_eq!(release, Transition::Released);
    }

    #[test]
    fn left_control_does_not_pass_for_right_control() {
        assert!(!modifier_down(RIGHT_CONTROL_KEYCODE, LEFT_CONTROL_HELD));
        assert!(modifier_down(59, LEFT_CONTROL_HELD));
        assert!(other_modifier_down(RIGHT_CONTROL_KEYCODE, LEFT_CONTROL_HELD | 0x2000));
    }

    #[test]
    fn caps_lock_on_does_not_turn_a_press_into_a_chord() {
        let caps_lock_on = RIGHT_CONTROL_HELD | (1 << 16);
        assert!(!other_modifier_down(RIGHT_CONTROL_KEYCODE, caps_lock_on));
    }

    #[test]
    fn events_without_device_bits_fall_back_to_the_family_flag() {
        let family_only = (1 << 18) | 0x100;
        assert!(modifier_down(RIGHT_CONTROL_KEYCODE, family_only));
        assert!(
            !other_modifier_down(RIGHT_CONTROL_KEYCODE, family_only),
            "the target's own family is not a second key"
        );
        assert!(other_modifier_down(RIGHT_CONTROL_KEYCODE, family_only | (1 << 17)), "Shift held is a chord");
    }

    #[test]
    fn right_command_and_option_use_their_own_device_bits() {
        assert!(modifier_down(RIGHT_COMMAND_KEYCODE, (1 << 20) | 0x10));
        assert!(!modifier_down(RIGHT_COMMAND_KEYCODE, (1 << 20) | 0x08));
        assert!(modifier_down(RIGHT_OPTION_KEYCODE, (1 << 19) | 0x40));
        assert!(!modifier_down(RIGHT_OPTION_KEYCODE, (1 << 19) | 0x20));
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

    /// The main-thread handler reads the same target a settings save stored
    /// from a Tauri worker thread. With a thread-local target the handler
    /// kept seeing `None` and Right Control silently died.
    #[test]
    fn target_stored_off_thread_reaches_the_main_thread_handler() {
        let _guard = TARGET_TEST_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        set_target(None);
        std::thread::spawn(|| set_target(Some(RIGHT_CONTROL_KEYCODE))).join().expect("worker thread stores the target");
        assert_eq!(target(), Some(RIGHT_CONTROL_KEYCODE));
        let (transition, _) = modifier_transition(target(), RIGHT_CONTROL_KEYCODE, true, false, false);
        assert_eq!(transition, Transition::Pressed);
    }

    /// A settings change from a worker thread replaces the startup target.
    #[test]
    fn settings_change_off_thread_replaces_the_startup_target() {
        let _guard = TARGET_TEST_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        set_target(Some(RIGHT_CONTROL_KEYCODE));
        std::thread::spawn(|| set_target(Some(RIGHT_COMMAND_KEYCODE)))
            .join()
            .expect("settings save stores the new target");
        assert_eq!(target(), Some(RIGHT_COMMAND_KEYCODE));
        let (transition, _) = modifier_transition(target(), RIGHT_CONTROL_KEYCODE, true, false, false);
        assert_eq!(transition, Transition::Ignored);
        let (transition, _) = modifier_transition(target(), RIGHT_COMMAND_KEYCODE, true, false, false);
        assert_eq!(transition, Transition::Pressed);
    }

    /// A permission refresh clears the target and the re-grant restores it,
    /// both visible to the main-thread handler.
    #[test]
    fn permission_refresh_cycle_keeps_the_target_visible() {
        let _guard = TARGET_TEST_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        set_target(Some(RIGHT_CONTROL_KEYCODE));
        reset();
        assert_eq!(target(), None);
        std::thread::spawn(|| set_target(Some(RIGHT_CONTROL_KEYCODE)))
            .join()
            .expect("permission grant stores the target");
        let (transition, _) = modifier_transition(target(), RIGHT_CONTROL_KEYCODE, true, false, false);
        assert_eq!(transition, Transition::Pressed);
    }
}
