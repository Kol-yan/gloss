// Minimal stand-in for the `tauri-plugin-opener` crate: the production tray
// module only opens the editor URL and ignores failures.
pub trait OpenerExt {
    fn opener(&self) -> Opener;
}

#[derive(Clone, Copy, Debug)]
pub struct Opener;

impl Opener {
    pub fn open_url<S: AsRef<str>, T>(&self, _url: S, _with: Option<T>) -> Result<(), ()> {
        Ok(())
    }
}
