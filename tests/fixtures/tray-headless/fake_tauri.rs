// Headless stand-in for the `tauri` API surface the production tray module
// uses. It models the two library facts the fix relies on, nothing more:
// `TrayIconBuilder::menu` keeps the SAME native root attached, while
// `TrayIcon::set_menu` keeps the NEW backing menu but drops the old Rust
// owner, which cancels tracking and destroys the native rows of the old root
// that macOS is still tracking in its nested event loop.
use std::any::Any;

#[derive(Debug, Clone, PartialEq)]
pub enum Error {
    MenuError,
    FailedToReceiveMessage,
}

pub type Result<T> = std::result::Result<T, Error>;

#[derive(Clone, Copy, Debug)]
pub struct Wry;

/// A handle a test binary can cheaply copy; `state` comes from the harness
/// binary, which registers its `AppState` once before driving the tray.
#[derive(Clone, Copy, Debug)]
pub struct AppHandle;

pub trait Manager {
    fn state<T: 'static>(&self) -> &'static T;
}

impl Manager for AppHandle {
    fn state<T: 'static>(&self) -> &'static T {
        fake::app_state()
            .downcast_ref::<T>()
            .expect("harness must register AppState first")
    }
}

impl AppHandle {
    pub fn run_on_main_thread<F: FnOnce() + Send + 'static>(&self, task: F) -> Result<()> {
        if fake::fail_dispatch() {
            return Err(Error::FailedToReceiveMessage);
        }
        if fake::deferred() {
            fake::queue_main(Box::new(task));
        } else {
            task();
        }
        Ok(())
    }

    pub fn exit(&self, _code: i32) {
        fake::note_exit();
    }
}

impl tauri_plugin_opener::OpenerExt for AppHandle {
    fn opener(&self) -> tauri_plugin_opener::Opener {
        tauri_plugin_opener::Opener
    }
}

pub mod image {
    use super::Result;

    #[derive(Clone, Debug)]
    pub struct Image;

    impl Image {
        pub fn from_bytes(_bytes: &[u8]) -> Result<Image> {
            Ok(Image)
        }
    }
}

pub mod menu {
    use super::{Manager, Result, Wry, fake};
    use std::marker::PhantomData;
    use std::sync::{Arc, Mutex};

    #[derive(Clone, Debug, PartialEq)]
    pub struct MenuId(pub String);

    impl From<&str> for MenuId {
        fn from(value: &str) -> Self {
            MenuId(value.to_owned())
        }
    }

    impl From<String> for MenuId {
        fn from(value: String) -> Self {
            MenuId(value)
        }
    }

    impl AsRef<str> for MenuId {
        fn as_ref(&self) -> &str {
            &self.0
        }
    }

    pub struct MenuEvent {
        pub id: MenuId,
    }

    impl MenuEvent {
        pub fn with_id(id: &str) -> Self {
            Self {
                id: MenuId(id.to_owned()),
            }
        }
    }

    pub trait IsMenuItem<R> {
        fn kind(&self) -> MenuItemKind<R>;
    }

    #[derive(Debug)]
    pub struct MenuItem<R> {
        pub id: MenuId,
        pub text: String,
        pub enabled: bool,
        _runtime: PhantomData<R>,
    }

    impl<R> Clone for MenuItem<R> {
        fn clone(&self) -> Self {
            Self {
                id: self.id.clone(),
                text: self.text.clone(),
                enabled: self.enabled,
                _runtime: PhantomData,
            }
        }
    }

    impl<R> MenuItem<R> {
        pub fn with_id<M, I: Into<MenuId>, T: AsRef<str>, A: AsRef<str>>(
            _manager: &M,
            id: I,
            text: T,
            enabled: bool,
            _accelerator: Option<A>,
        ) -> Result<Self> {
            if fake::fail_build() {
                return Err(super::Error::MenuError);
            }
            if fake::fail_full_items() {
                let id: MenuId = id.into();
                if !["settings", "quit", "practice", "my-words"].contains(&id.as_ref()) {
                    return Err(super::Error::MenuError);
                }
                return Ok(Self {
                    id,
                    text: text.as_ref().to_owned(),
                    enabled,
                    _runtime: PhantomData,
                });
            }
            Ok(Self {
                id: id.into(),
                text: text.as_ref().to_owned(),
                enabled,
                _runtime: PhantomData,
            })
        }

        pub fn set_accelerator<A: AsRef<str>>(&self, accelerator: Option<A>) -> Result<()> {
            // A recorded malformed accelerator is rejected before native
            // mutation, matching the library parser's error contract.
            let value = accelerator.as_ref().map(AsRef::as_ref);
            if fake::fail_accelerator() || fake::fail_build() || value == Some("not-a-shortcut") {
                fake::set_check_accelerator(false);
                return Err(super::Error::MenuError);
            }
            fake::set_check_accelerator(value.is_some());
            Ok(())
        }

        pub fn id(&self) -> &MenuId {
            &self.id
        }
    }

    impl<R> IsMenuItem<R> for MenuItem<R> {
        fn kind(&self) -> MenuItemKind<R> {
            MenuItemKind::MenuItem(self.clone())
        }
    }

    #[derive(Debug)]
    pub struct CheckMenuItem<R> {
        pub id: MenuId,
        pub text: String,
        pub checked: bool,
        _runtime: PhantomData<R>,
    }

    impl<R> Clone for CheckMenuItem<R> {
        fn clone(&self) -> Self {
            Self {
                id: self.id.clone(),
                text: self.text.clone(),
                checked: self.checked,
                _runtime: PhantomData,
            }
        }
    }

    impl<R> CheckMenuItem<R> {
        pub fn with_id<M, I: Into<MenuId>, T: AsRef<str>, A: AsRef<str>>(
            _manager: &M,
            id: I,
            text: T,
            _enabled: bool,
            checked: bool,
            _accelerator: Option<A>,
        ) -> Result<Self> {
            if fake::fail_build() {
                return Err(super::Error::MenuError);
            }
            if fake::fail_full_items() {
                let id: MenuId = id.into();
                if !["settings", "quit", "practice", "my-words"].contains(&id.as_ref()) {
                    return Err(super::Error::MenuError);
                }
                return Ok(Self {
                    id,
                    text: text.as_ref().to_owned(),
                    checked,
                    _runtime: PhantomData,
                });
            }
            Ok(Self {
                id: id.into(),
                text: text.as_ref().to_owned(),
                checked,
                _runtime: PhantomData,
            })
        }

        pub fn id(&self) -> &MenuId {
            &self.id
        }
    }

    impl<R> IsMenuItem<R> for CheckMenuItem<R> {
        fn kind(&self) -> MenuItemKind<R> {
            MenuItemKind::Check(self.clone())
        }
    }

    #[derive(Debug)]
    pub struct PredefinedMenuItem<R> {
        _runtime: PhantomData<R>,
    }

    impl<R> Clone for PredefinedMenuItem<R> {
        fn clone(&self) -> Self {
            Self { _runtime: PhantomData }
        }
    }

    impl<R> PredefinedMenuItem<R> {
        pub fn separator<M>(_manager: &M) -> Result<Self> {
            if fake::fail_build() || fake::fail_full_items() {
                return Err(super::Error::MenuError);
            }
            Ok(Self { _runtime: PhantomData })
        }
    }

    impl<R> IsMenuItem<R> for PredefinedMenuItem<R> {
        fn kind(&self) -> MenuItemKind<R> {
            MenuItemKind::Predefined(self.clone())
        }
    }

    /// A row that opens more rows; its label lists them.
    #[derive(Debug)]
    pub struct Submenu<R> {
        text: String,
        _runtime: PhantomData<R>,
    }

    impl<R> Clone for Submenu<R> {
        fn clone(&self) -> Self {
            Self {
                text: self.text.clone(),
                _runtime: PhantomData,
            }
        }
    }

    impl<R> Submenu<R> {
        pub fn with_id_and_items<M, I: Into<MenuId>, T: AsRef<str>>(
            _manager: &M,
            _id: I,
            text: T,
            _enabled: bool,
            items: &[&dyn IsMenuItem<R>],
        ) -> Result<Self> {
            if fake::fail_build() || fake::fail_full_items() {
                return Err(super::Error::MenuError);
            }
            let rows: Vec<String> = items.iter().map(|item| item.kind().label().to_owned()).collect();
            Ok(Self {
                text: format!("{}>{}", text.as_ref(), rows.join(",")),
                _runtime: PhantomData,
            })
        }

        pub fn append_items(&self, _items: &[&dyn IsMenuItem<R>]) -> Result<()> {
            Ok(())
        }

        pub fn insert_items(&self, _items: &[&dyn IsMenuItem<R>], _position: usize) -> Result<()> {
            Ok(())
        }
    }

    impl<R> IsMenuItem<R> for Submenu<R> {
        fn kind(&self) -> MenuItemKind<R> {
            MenuItemKind::Submenu(self.clone())
        }
    }

    pub const HELP_SUBMENU_ID: &str = "__tauri_help_menu__";

    #[derive(Debug)]
    pub enum MenuItemKind<R> {
        Submenu(Submenu<R>),
        MenuItem(MenuItem<R>),
        Check(CheckMenuItem<R>),
        Predefined(PredefinedMenuItem<R>),
    }

    impl<R> Clone for MenuItemKind<R> {
        fn clone(&self) -> Self {
            match self {
                MenuItemKind::Submenu(item) => MenuItemKind::Submenu(item.clone()),
                MenuItemKind::MenuItem(item) => MenuItemKind::MenuItem(item.clone()),
                MenuItemKind::Check(item) => MenuItemKind::Check(item.clone()),
                MenuItemKind::Predefined(item) => MenuItemKind::Predefined(item.clone()),
            }
        }
    }

    impl<R> MenuItemKind<R> {
        pub fn as_submenu(&self) -> Option<&Submenu<R>> {
            match self {
                MenuItemKind::Submenu(item) => Some(item),
                _ => None,
            }
        }

        pub fn label(&self) -> &str {
            match self {
                MenuItemKind::Submenu(item) => item.text.as_str(),
                MenuItemKind::MenuItem(item) => item.text.as_str(),
                MenuItemKind::Check(item) => item.text.as_str(),
                MenuItemKind::Predefined(_) => "---",
            }
        }
    }

    impl<R> IsMenuItem<R> for MenuItemKind<R> {
        fn kind(&self) -> MenuItemKind<R> {
            self.clone()
        }
    }

    /// One native root. Clones share its rows, like the real reference-counted
    /// menu, while fault flags let a scenario fail one native step at a time.
    #[derive(Debug)]
    pub struct Menu<R = Wry> {
        pub id: u64,
        pub(crate) rows: Arc<Mutex<Vec<MenuItemKind<R>>>>,
    }

    impl<R> Clone for Menu<R> {
        fn clone(&self) -> Self {
            Self {
                id: self.id,
                rows: Arc::clone(&self.rows),
            }
        }
    }

    impl Menu<Wry> {
        fn fresh() -> Self {
            Self {
                id: fake::next_menu_id(),
                rows: Arc::new(Mutex::new(Vec::new())),
            }
        }

        pub fn with_items<M: Manager>(
            _manager: &M,
            items: &[&dyn IsMenuItem<Wry>],
        ) -> Result<Self> {
            if fake::fail_root() {
                return Err(super::Error::MenuError);
            }
            let menu = Self::fresh();
            for item in items {
                menu.append(*item)?;
            }
            Ok(menu)
        }

        /// The app menu macOS shows while a gloss window is in front.
        pub fn default(_app: &super::AppHandle) -> Result<Self> {
            Ok(Self::fresh())
        }

        pub fn get(&self, _id: &str) -> Option<MenuItemKind<Wry>> {
            None
        }

            pub fn items(&self) -> Result<Vec<MenuItemKind<Wry>>> {
                if fake::fail_snapshot() {
                    return Err(super::Error::MenuError);
                }
                Ok(self.rows.lock().unwrap().clone())
            }

        pub fn append(&self, item: &dyn IsMenuItem<Wry>) -> Result<()> {
            if fake::fail_append() {
                return Err(super::Error::MenuError);
            }
            let mut rows = self.rows.lock().unwrap();
            rows.push(item.kind());
            let count = rows.len();
            drop(rows);
            fake::note_mutation(self.id, count);
            Ok(())
        }

        pub fn remove_at(&self, position: usize) -> Result<Option<MenuItemKind<Wry>>> {
            if fake::fail_remove_at() == Some(position) {
                return Err(super::Error::MenuError);
            }
            let mut rows = self.rows.lock().unwrap();
            if position >= rows.len() {
                return Err(super::Error::MenuError);
            }
            let item = rows.remove(position);
            let count = rows.len();
            drop(rows);
            fake::note_mutation(self.id, count);
            Ok(Some(item))
        }
    }
}

pub trait ContextMenu {
    fn clone_menu(&self) -> menu::Menu<Wry>;
}

impl ContextMenu for menu::Menu<Wry> {
    fn clone_menu(&self) -> menu::Menu<Wry> {
        self.clone()
    }
}

pub mod tray {
    use super::{AppHandle, ContextMenu, Result, fake, menu::Menu, menu::MenuEvent};
    use super::Wry;

    #[derive(Clone, Debug)]
    pub struct TrayIcon;

    impl TrayIcon {
        pub fn set_menu<M: ContextMenu + 'static>(&self, menu: Option<M>) -> Result<()> {
            fake::tray_set_menu(menu.map(|item| item.clone_menu()));
            Ok(())
        }

        pub fn set_title<S: AsRef<str>>(&self, _title: Option<S>) -> Result<()> {
            Ok(())
        }

        pub fn set_tooltip<S: AsRef<str>>(&self, _tooltip: Option<S>) -> Result<()> {
            Ok(())
        }

        pub fn set_icon(&self, _icon: Option<super::image::Image>) -> Result<()> {
            Ok(())
        }

        pub fn set_icon_as_template(&self, _template: bool) -> Result<()> {
            Ok(())
        }
    }

    pub struct TrayIconBuilder {
        menu: Option<Menu<Wry>>,
    }

    impl TrayIconBuilder {
        pub fn with_id(_id: &str) -> Self {
            Self { menu: None }
        }

        pub fn menu<M: ContextMenu>(mut self, menu: &M) -> Self {
            self.menu = Some(menu.clone_menu());
            self
        }

        pub fn icon(self, _icon: super::image::Image) -> Self {
            self
        }

        pub fn icon_as_template(self, _template: bool) -> Self {
            self
        }

        pub fn tooltip<S: AsRef<str>>(self, _tooltip: S) -> Self {
            self
        }

        pub fn show_menu_on_left_click(self, _enable: bool) -> Self {
            self
        }

        pub fn on_menu_event<F>(self, handler: F) -> Self
        where
            F: Fn(&AppHandle, MenuEvent) + Send + Sync + 'static,
        {
            fake::store_menu_handler(Box::new(handler));
            self
        }

        pub fn build(self, _app: &AppHandle) -> Result<TrayIcon> {
            if fake::fail_icon() {
                return Err(super::Error::MenuError);
            }
            fake::tray_build(self.menu);
            Ok(TrayIcon)
        }
    }
}

/// Test controls and readouts. Only the harness binary in the same process
/// uses these; the production tray module never sees them.
pub mod fake {
    use super::menu::Menu;
    use super::menu::MenuItemKind;
    use super::AppHandle;
    use super::Wry;
    use super::Any;
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::{Mutex, OnceLock};

    struct Tray {
        backing: Option<Menu<Wry>>,
        tracked: Option<u64>,
        tracking: bool,
        cancelled: bool,
        builder_menu: bool,
        builder_id: Option<u64>,
        builder_rows: usize,
        set_menu_calls: u64,
        min_rows: Option<usize>,
    }

    impl Tray {
        fn new() -> Self {
            Self {
                backing: None,
                tracked: None,
                tracking: false,
                cancelled: false,
                builder_menu: false,
                builder_id: None,
                builder_rows: 0,
                set_menu_calls: 0,
                min_rows: None,
            }
        }
    }

    static TRAY: OnceLock<Mutex<Tray>> = OnceLock::new();
    static QUEUE: OnceLock<Mutex<Vec<Box<dyn FnOnce() + Send>>>> = OnceLock::new();
    static NEXT_MENU_ID: AtomicU64 = AtomicU64::new(1);
    static DEFERRED: AtomicBool = AtomicBool::new(false);
    static FAIL_BUILD: AtomicBool = AtomicBool::new(false);
    static FAIL_APPEND: AtomicBool = AtomicBool::new(false);
    static FAIL_ACCELERATOR: AtomicBool = AtomicBool::new(false);
    static CHECK_ACCELERATOR: AtomicBool = AtomicBool::new(false);
    static FAIL_FULL_ITEMS: AtomicBool = AtomicBool::new(false);
    static FAIL_ROOT: AtomicBool = AtomicBool::new(false);
    static FAIL_ICON: AtomicBool = AtomicBool::new(false);
    static FAIL_SNAPSHOT: AtomicBool = AtomicBool::new(false);
    static FAIL_DISPATCH: AtomicBool = AtomicBool::new(false);
    static HANDLER: OnceLock<Mutex<Option<Box<dyn Fn(&AppHandle, super::menu::MenuEvent) + Send + Sync>>>> =
        OnceLock::new();
    static SETTINGS_OPENS: AtomicU64 = AtomicU64::new(0);
    static EXITS: AtomicU64 = AtomicU64::new(0);
    static FAIL_REMOVE_AT: OnceLock<Mutex<Option<usize>>> = OnceLock::new();
    static STATE: OnceLock<&'static (dyn Any + Send + Sync)> = OnceLock::new();

    fn tray() -> &'static Mutex<Tray> {
        TRAY.get_or_init(|| Mutex::new(Tray::new()))
    }

    fn lock() -> std::sync::MutexGuard<'static, Tray> {
        tray().lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn reset() {
        *lock() = Tray::new();
        QUEUE
            .get_or_init(|| Mutex::new(Vec::new()))
            .lock()
            .unwrap()
            .clear();
        FAIL_REMOVE_AT
            .get_or_init(|| Mutex::new(None))
            .lock()
            .unwrap()
            .take();
        DEFERRED.store(false, Ordering::SeqCst);
        FAIL_BUILD.store(false, Ordering::SeqCst);
        FAIL_APPEND.store(false, Ordering::SeqCst);
        FAIL_ACCELERATOR.store(false, Ordering::SeqCst);
        FAIL_FULL_ITEMS.store(false, Ordering::SeqCst);
        FAIL_ROOT.store(false, Ordering::SeqCst);
        FAIL_ICON.store(false, Ordering::SeqCst);
        FAIL_SNAPSHOT.store(false, Ordering::SeqCst);
        FAIL_DISPATCH.store(false, Ordering::SeqCst);
        SETTINGS_OPENS.store(0, Ordering::SeqCst);
        EXITS.store(0, Ordering::SeqCst);
    }

    pub fn set_app_state(state: &'static (dyn Any + Send + Sync)) {
        let _ = STATE.set(state);
    }

    pub fn app_state() -> &'static (dyn Any + Send + Sync) {
        *STATE.get().expect("harness must register AppState first")
    }

    pub fn next_menu_id() -> u64 {
        NEXT_MENU_ID.fetch_add(1, Ordering::SeqCst)
    }

    pub fn tray_build(menu: Option<Menu<Wry>>) {
        let mut tray = lock();
        if let Some(menu) = menu.as_ref() {
            tray.builder_menu = true;
            tray.builder_id = Some(menu.id);
            tray.builder_rows = menu.rows.lock().unwrap().len();
        }
        tray.backing = menu;
    }

    /// Keeps the NEW backing menu; drops the old Rust owner. When the dropped
    /// owner was the root macOS is tracking, tracking ends and the tracked
    /// root loses its native rows.
    pub fn tray_set_menu(menu: Option<Menu<Wry>>) {
        let mut tray = lock();
        let old = std::mem::replace(&mut tray.backing, menu);
        tray.set_menu_calls += 1;
        if let Some(old) = old {
            if tray.tracking && tray.tracked == Some(old.id) {
                tray.tracking = false;
                tray.cancelled = true;
                tray.tracked = None;
                old.rows.lock().unwrap().clear();
            }
        }
    }

    /// The first click: macOS attaches the backing menu and starts tracking it
    /// in a nested event loop, which then drains the queued refresh.
    pub fn first_click() {
        let mut tray = lock();
        if tray.tracking {
            return;
        }
        tray.tracking = true;
        tray.cancelled = false;
        tray.tracked = tray.backing.as_ref().map(|menu| menu.id);
        tray.min_rows = tray
            .backing
            .as_ref()
            .map(|menu| menu.rows.lock().unwrap().len());
    }

    pub fn note_mutation(id: u64, count: usize) {
        let mut tray = lock();
        if tray.tracking && tray.tracked == Some(id) {
            tray.min_rows = Some(tray.min_rows.unwrap_or(count).min(count));
        }
    }

    pub fn set_deferred(deferred: bool) {
        DEFERRED.store(deferred, Ordering::SeqCst);
    }

    pub fn deferred() -> bool {
        DEFERRED.load(Ordering::SeqCst)
    }

    pub fn queue_main(task: Box<dyn FnOnce() + Send>) {
        QUEUE
            .get_or_init(|| Mutex::new(Vec::new()))
            .lock()
            .unwrap()
            .push(task);
    }

    pub fn drain() {
        loop {
            let task = QUEUE
                .get_or_init(|| Mutex::new(Vec::new()))
                .lock()
                .unwrap()
                .pop();
            match task {
                Some(task) => task(),
                None => break,
            }
        }
    }

    pub fn set_fail_build(fail: bool) {
        FAIL_BUILD.store(fail, Ordering::SeqCst);
    }

    pub fn fail_build() -> bool {
        FAIL_BUILD.load(Ordering::SeqCst)
    }

    pub fn set_fail_append(fail: bool) {
        FAIL_APPEND.store(fail, Ordering::SeqCst);
    }

    pub fn fail_append() -> bool {
        FAIL_APPEND.load(Ordering::SeqCst)
    }

    pub fn set_check_accelerator(present: bool) {
        CHECK_ACCELERATOR.store(present, Ordering::SeqCst);
    }

    pub fn check_accelerator() -> bool {
        CHECK_ACCELERATOR.load(Ordering::SeqCst)
    }

    pub fn set_fail_accelerator(fail: bool) {
        FAIL_ACCELERATOR.store(fail, Ordering::SeqCst);
    }

    pub fn fail_accelerator() -> bool {
        FAIL_ACCELERATOR.load(Ordering::SeqCst)
    }

    pub fn set_fail_full_items(fail: bool) {
        FAIL_FULL_ITEMS.store(fail, Ordering::SeqCst);
    }

    pub fn fail_full_items() -> bool {
        FAIL_FULL_ITEMS.load(Ordering::SeqCst)
    }

    pub fn set_fail_root(fail: bool) {
        FAIL_ROOT.store(fail, Ordering::SeqCst);
    }

    pub fn fail_root() -> bool {
        FAIL_ROOT.load(Ordering::SeqCst)
    }

    pub fn set_fail_icon(fail: bool) {
        FAIL_ICON.store(fail, Ordering::SeqCst);
    }

    pub fn fail_icon() -> bool {
        FAIL_ICON.load(Ordering::SeqCst)
    }

    pub fn set_fail_snapshot(fail: bool) {
        FAIL_SNAPSHOT.store(fail, Ordering::SeqCst);
    }

    pub fn fail_snapshot() -> bool {
        FAIL_SNAPSHOT.load(Ordering::SeqCst)
    }

    pub fn set_fail_dispatch(fail: bool) {
        FAIL_DISPATCH.store(fail, Ordering::SeqCst);
    }

    pub fn fail_dispatch() -> bool {
        FAIL_DISPATCH.load(Ordering::SeqCst)
    }

    pub fn store_menu_handler(handler: Box<dyn Fn(&AppHandle, super::menu::MenuEvent) + Send + Sync>) {
        *HANDLER.get_or_init(|| Mutex::new(None)).lock().unwrap() = Some(handler);
    }

    pub fn fire_menu_event(id: &str) {
        let handler = HANDLER.get_or_init(|| Mutex::new(None)).lock().unwrap();
        if let Some(handler) = handler.as_ref() {
            handler(&AppHandle, super::menu::MenuEvent::with_id(id));
        }
    }

    pub fn note_settings_open() {
        SETTINGS_OPENS.fetch_add(1, Ordering::SeqCst);
    }

    pub fn settings_opens() -> u64 {
        SETTINGS_OPENS.load(Ordering::SeqCst)
    }

    pub fn note_exit() {
        EXITS.fetch_add(1, Ordering::SeqCst);
    }

    pub fn exits() -> u64 {
        EXITS.load(Ordering::SeqCst)
    }

    pub fn set_fail_remove_at(position: Option<usize>) {
        *FAIL_REMOVE_AT.get_or_init(|| Mutex::new(None)).lock().unwrap() = position;
    }

    pub fn fail_remove_at() -> Option<usize> {
        *FAIL_REMOVE_AT.get_or_init(|| Mutex::new(None)).lock().unwrap()
    }

    fn signature(rows: &[MenuItemKind<Wry>]) -> String {
        rows.iter().map(|row| row.label()).collect::<Vec<_>>().join("|")
    }

    pub fn backing_rows() -> usize {
        lock()
            .backing
            .as_ref()
            .map(|menu| menu.rows.lock().unwrap().len())
            .unwrap_or(0)
    }

    pub fn backing_signature() -> String {
        lock()
            .backing
            .as_ref()
            .map(|menu| signature(&menu.rows.lock().unwrap()))
            .unwrap_or_default()
    }

    pub fn backing_id() -> u64 {
        lock().backing.as_ref().map(|menu| menu.id).unwrap_or(0)
    }

    pub fn builder_had_menu() -> bool {
        lock().builder_menu
    }

    pub fn builder_rows() -> usize {
        lock().builder_rows
    }

    pub fn builder_id() -> u64 {
        lock().builder_id.unwrap_or(0)
    }

    pub fn set_menu_calls() -> usize {
        lock().set_menu_calls as usize
    }

    pub fn tracking() -> bool {
        lock().tracking
    }

    pub fn cancelled() -> bool {
        lock().cancelled
    }

    pub fn min_rows() -> usize {
        lock().min_rows.unwrap_or(0)
    }
}
