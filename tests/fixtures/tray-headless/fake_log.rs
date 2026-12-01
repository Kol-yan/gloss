// Minimal stand-in for the `log` crate: the production tray module only
// needs the formatting macros, never a real logger.
#[macro_export]
macro_rules! info {
    ($($arg:tt)*) => {{
        let _ = format!($($arg)*);
    }};
}

#[macro_export]
macro_rules! warn {
    ($($arg:tt)*) => {{
        let _ = format!($($arg)*);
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
