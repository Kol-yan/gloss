//! "Open at login" through macOS's own login items (`SMAppService`, macOS 13
//! and newer). macOS keeps the choice and the person can change it in System
//! Settings too, so gloss stores nothing: every answer is read from macOS, and
//! gloss registers only when the person turns the switch on.

use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum LoginItem {
    /// This system or this copy of the app cannot do it: no row.
    Unavailable,
    Off,
    On,
    /// Turned off in System Settings; only the person can turn it on there.
    Blocked,
}

/// The three calls of the system service, so tests need no real login item.
trait Service {
    /// The raw `SMAppServiceStatus`, or None where there is no such service.
    fn status(&self) -> Option<isize>;
    fn register(&self) -> bool;
    fn unregister(&self) -> bool;
}

fn read(service: &dyn Service) -> LoginItem {
    match service.status() {
        None => LoginItem::Unavailable,
        Some(1) => LoginItem::On,
        Some(2) => LoginItem::Blocked,
        // 0 is "not registered"; 3, "not found", is also what macOS says of an
        // app it has never registered.
        Some(_) => LoginItem::Off,
    }
}

/// Asks macOS for the change and answers with what macOS says afterwards, so
/// a refusal is never shown as done.
fn change(service: &dyn Service, on: bool) -> LoginItem {
    let wanted = if on { LoginItem::On } else { LoginItem::Off };
    let before = read(service);
    if before == LoginItem::Unavailable || before == wanted {
        return before;
    }
    let accepted = if on { service.register() } else { service.unregister() };
    let after = read(service);
    log::info!("[gloss] open at login: asked for {wanted:?}, accepted={accepted}, now {after:?}");
    after
}

/// macOS starts exactly this copy at login. A program outside a bundle or the
/// hidden copy macOS runs from a fresh download would be gone by then.
fn stays_in_place(program: &std::path::Path) -> bool {
    let text = program.to_string_lossy();
    text.contains(".app/Contents/MacOS/") && !text.contains("/AppTranslocation/")
}

#[cfg(target_os = "macos")]
mod system {
    use objc2::msg_send;
    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, AnyObject};
    use objc2_foundation::NSError;

    #[link(name = "ServiceManagement", kind = "framework")]
    unsafe extern "C" {}

    pub struct MainApp;

    impl MainApp {
        /// Looked up by name: the class does not exist before macOS 13.
        fn service() -> Option<Retained<AnyObject>> {
            let class = AnyClass::get(c"SMAppService")?;
            // SAFETY: a class property without arguments that returns an object.
            unsafe { msg_send![class, mainAppService] }
        }
    }

    impl super::Service for MainApp {
        fn status(&self) -> Option<isize> {
            let service = Self::service()?;
            // SAFETY: `status` is an NSInteger enum property.
            Some(unsafe { msg_send![&*service, status] })
        }

        fn register(&self) -> bool {
            let Some(service) = Self::service() else { return false };
            // SAFETY: the documented signature, with the error out parameter.
            let done: Result<(), Retained<NSError>> = unsafe { msg_send![&*service, registerAndReturnError: _] };
            report("register", done)
        }

        fn unregister(&self) -> bool {
            let Some(service) = Self::service() else { return false };
            // SAFETY: the documented signature, with the error out parameter.
            let done: Result<(), Retained<NSError>> = unsafe { msg_send![&*service, unregisterAndReturnError: _] };
            report("unregister", done)
        }
    }

    fn report(action: &str, done: Result<(), Retained<NSError>>) -> bool {
        if let Err(error) = &done {
            log::warn!("[gloss] open at login: {action} failed with code {}", error.code());
        }
        done.is_ok()
    }

    pub fn open_settings() -> bool {
        let Some(class) = AnyClass::get(c"SMAppService") else { return false };
        // SAFETY: a class method without arguments or a result.
        unsafe {
            let _: () = msg_send![class, openSystemSettingsLoginItems];
        }
        true
    }
}

pub fn state() -> LoginItem {
    with_service(read)
}

pub fn set(on: bool) -> LoginItem {
    with_service(|service| change(service, on))
}

#[cfg(target_os = "macos")]
fn with_service(run: impl FnOnce(&dyn Service) -> LoginItem) -> LoginItem {
    if std::env::current_exe().is_ok_and(|program| stays_in_place(&program)) {
        run(&system::MainApp)
    } else {
        LoginItem::Unavailable
    }
}

#[cfg(not(target_os = "macos"))]
fn with_service(_run: impl FnOnce(&dyn Service) -> LoginItem) -> LoginItem {
    LoginItem::Unavailable
}

pub fn open_settings() -> bool {
    #[cfg(target_os = "macos")]
    return system::open_settings();
    #[cfg(not(target_os = "macos"))]
    false
}

#[cfg(test)]
mod tests {
    use std::cell::{Cell, RefCell};
    use std::path::Path;

    use super::*;

    struct Fake {
        status: Cell<Option<isize>>,
        accepts: bool,
        calls: RefCell<Vec<&'static str>>,
    }

    impl Fake {
        fn new(status: Option<isize>, accepts: bool) -> Self {
            Self { status: Cell::new(status), accepts, calls: RefCell::default() }
        }
    }

    impl Service for Fake {
        fn status(&self) -> Option<isize> {
            self.status.get()
        }
        fn register(&self) -> bool {
            self.calls.borrow_mut().push("register");
            if self.accepts {
                self.status.set(Some(1));
            }
            self.accepts
        }
        fn unregister(&self) -> bool {
            self.calls.borrow_mut().push("unregister");
            if self.accepts {
                self.status.set(Some(0));
            }
            self.accepts
        }
    }

    #[test]
    fn reads_every_answer_of_macos_and_registers_nothing_by_itself() {
        for (status, state) in [
            (None, LoginItem::Unavailable),
            (Some(0), LoginItem::Off),
            (Some(1), LoginItem::On),
            (Some(2), LoginItem::Blocked),
            (Some(3), LoginItem::Off),
        ] {
            let service = Fake::new(status, true);
            assert_eq!(read(&service), state);
            assert!(service.calls.borrow().is_empty());
        }
    }

    #[test]
    fn a_refusal_is_not_shown_as_done() {
        assert_eq!(change(&Fake::new(Some(3), true), true), LoginItem::On);
        assert_eq!(change(&Fake::new(Some(3), false), true), LoginItem::Off);
        assert_eq!(change(&Fake::new(Some(1), true), false), LoginItem::Off);
        assert_eq!(change(&Fake::new(Some(1), false), false), LoginItem::On);
    }

    #[test]
    fn asks_macos_nothing_when_there_is_nothing_to_change() {
        for (status, on) in [(Some(1), true), (Some(0), false), (None, true)] {
            let service = Fake::new(status, true);
            change(&service, on);
            assert!(service.calls.borrow().is_empty());
        }
    }

    #[test]
    fn only_an_app_that_stays_in_place_can_open_at_login() {
        assert!(stays_in_place(Path::new("/Applications/gloss.app/Contents/MacOS/gloss-desktop")));
        assert!(!stays_in_place(Path::new("/work/target/debug/gloss-desktop")));
        assert!(!stays_in_place(Path::new(
            "/private/var/folders/x/T/AppTranslocation/1/d/gloss.app/Contents/MacOS/gloss-desktop"
        )));
    }
}
