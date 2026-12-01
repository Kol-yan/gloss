// Minimal stand-in for the `log` crate: the production tray module only
// needs the formatting macros, never a real logger.
pub mod __counter {
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicU64, Ordering};

    static MESSAGES: Mutex<Vec<String>> = Mutex::new(Vec::new());
    static WARNS: AtomicU64 = AtomicU64::new(0);

    pub fn add_warn(message: String) {
        WARNS.fetch_add(1, Ordering::SeqCst);
        MESSAGES.lock().unwrap().push(message);
    }

    pub fn messages() -> String {
        MESSAGES.lock().unwrap().join("|")
    }

    pub fn warns() -> u64 {
        WARNS.load(Ordering::SeqCst)
    }

    pub fn reset() {
        WARNS.store(0, Ordering::SeqCst);
    }
}

#[macro_export]
macro_rules! info {
    ($($arg:tt)*) => {{
        let _ = format!($($arg)*);
    }};
}

#[macro_export]
macro_rules! warn {
    ($($arg:tt)*) => {{
        $crate::__counter::add_warn(format!($($arg)*));
    }};
}

#[macro_export]
macro_rules! error {
    ($($arg:tt)*) => {{
        let _ = format!($($arg)*);
    }};
}

#[macro_export]
macro_rules! debug {
    ($($arg:tt)*) => {{
        let _ = format!($($arg)*);
    }};
}
