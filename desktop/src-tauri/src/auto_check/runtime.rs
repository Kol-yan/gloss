//! Wires the watcher to macOS. One reader thread makes every Accessibility
//! call; it is woken by events, never by polling the field.
//!
//! The main thread only hands events on: Accessibility notifications of the
//! frontmost app, another app coming to the front, and scroll wheel steps.
//! The reader reads the focused field, probes each app once per version
//! (level A, B or C), runs the local check after a typing pause and measures
//! and draws the underlines. With nothing to underline it waits without a
//! timer, so gloss stays idle at rest.

use std::cell::RefCell;
use std::collections::HashSet;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter, Manager};

use crate::api::{Suggestion, SuggestionCategory};
use crate::platform::observer::{self, Notice};
use crate::platform::text_geometry::{self as geometry, AppIdentity, Focus};
use crate::platform::{self, TextField, events, overlay};
use crate::state::{AppState, lock};
use crate::windows;

use super::lines::{LineAction, Lines};
use super::positions::PositionMap;
use super::probe::{self, AppKey, Asked, Level, LevelStore, Reading, Verdict};
use super::underlines::{self, Fix, FrameKey, Rect, Tone};
use super::{Action, MAX_CHARS, Watcher};

/// What wakes the reader thread.
enum Event {
    /// Some app became frontmost.
    Activated,
    /// An Accessibility notification from the observed process.
    Notice(i32, Notice),
    /// A scroll wheel or trackpad step anywhere.
    Scrolled,
    /// The local checker answered.
    Answer {
        token: u64,
        text: String,
        suggestions: Vec<Suggestion>,
    },
    #[cfg(debug_assertions)]
    Simulate(String),
    Stop,
}

static SENDER: Mutex<Option<Sender<Event>>> = Mutex::new(None);
static WATCHER: Mutex<Option<Watcher>> = Mutex::new(None);
/// Keeps the field's element so the panel can apply its fixes later.
static LAST_FIELD: Mutex<Option<TextField>> = Mutex::new(None);
/// The visible part of the field, where the badge goes.
static BADGE_FRAME: Mutex<Option<(f64, f64, f64, f64)>> = Mutex::new(None);
/// Probe results, per app and version, for this run of gloss.
static LEVELS: LazyLock<Mutex<LevelStore>> = LazyLock::new(|| Mutex::new(LevelStore::default()));

thread_local! {
    // Main thread only: the AppKit subscriptions of the running reader.
    static SUBSCRIPTIONS: RefCell<Option<events::Subscriptions>> = const { RefCell::new(None) };
}

/// The watcher, shared by the reader and the commands.
fn with_watcher<T>(change: impl FnOnce(&mut Watcher) -> T) -> T {
    let mut slot = lock(&WATCHER);
    change(slot.get_or_insert_with(Watcher::default))
}

fn send(event: Event) -> bool {
    lock(&SENDER).as_ref().is_some_and(|sender| sender.send(event).is_ok())
}

/// Starts the feature, if the learner has it on and there is a session.
pub fn start(app: &AppHandle) {
    stop_reader(app);
    let state = app.state::<AppState>();
    if !state.settings().check_as_you_type {
        return;
    }
    crate::writing::refresh_words(app);
    if state.platform.accessibility() != platform::Permission::Granted {
        log::info!("[gloss] as-you-type: Accessibility is off, not watching");
        return;
    }
    let (sender, receiver) = mpsc::channel();
    *lock(&SENDER) = Some(sender.clone());
    let activated = sender.clone();
    let scrolled = sender.clone();
    let _ = app.run_on_main_thread(move || {
        let subscriptions = events::subscribe(
            move || {
                let _ = activated.send(Event::Activated);
            },
            move || {
                let _ = scrolled.send(Event::Scrolled);
            },
        );
        SUBSCRIPTIONS.with(|cell| *cell.borrow_mut() = Some(subscriptions));
    });
    let reader = Reader::new(app.clone(), sender.clone());
    let spawned = std::thread::Builder::new().name("gloss-field-reader".into()).spawn(move || reader.run(receiver));
    if spawned.is_err() {
        log::warn!("[gloss] as-you-type: the field reader could not start");
        return;
    }
    let _ = sender.send(Event::Activated);
    log::info!("[gloss] as-you-type: watching the frontmost text field");
}

fn stop_reader(app: &AppHandle) {
    if let Some(sender) = lock(&SENDER).take() {
        let _ = sender.send(Event::Stop);
    }
    let _ = app.run_on_main_thread(|| {
        SUBSCRIPTIONS.with(|cell| drop(cell.borrow_mut().take()));
        overlay::hide();
    });
    with_watcher(|watcher| *watcher = Watcher::default());
    *lock(&LAST_FIELD) = None;
    *lock(&BADGE_FRAME) = None;
}

/// The app whose field is read, and how gloss treats it.
struct FrontApp {
    pid: i32,
    identity: AppIdentity,
    key: AppKey,
}

/// An Electron app is probed again once its accessibility tree is built.
struct SecondProbe {
    at: Instant,
    pid: i32,
    first: Verdict,
}

struct Reader {
    app: AppHandle,
    sender: Sender<Event>,
    observed: Option<(i32, observer::Observation)>,
    front: Option<FrontApp>,
    /// Electron processes already asked to build their accessibility tree.
    manual: HashSet<i32>,
    second_probe: Option<SecondProbe>,
    field: Option<TextField>,
    /// Marked ranges of `field.value` (raw UTF-16, before the slice offset).
    marks: Vec<Fix>,
    lines: Lines,
    frame_key: Option<FrameKey>,
    overlay_shown: bool,
}

impl Reader {
    fn new(app: AppHandle, sender: Sender<Event>) -> Self {
        Self {
            app,
            sender,
            observed: None,
            front: None,
            manual: HashSet::new(),
            second_probe: None,
            field: None,
            marks: Vec::new(),
            lines: Lines::default(),
            frame_key: None,
            overlay_shown: false,
        }
    }

    fn run(mut self, receiver: Receiver<Event>) {
        loop {
            if self.app.try_state::<AppState>().is_none() {
                break;
            }
            let event = match self.next_deadline() {
                Some(at) => match receiver.recv_timeout(at.saturating_duration_since(Instant::now())) {
                    Ok(event) => Some(event),
                    Err(RecvTimeoutError::Timeout) => None,
                    Err(RecvTimeoutError::Disconnected) => break,
                },
                // Nothing scheduled: sleep until an event arrives.
                None => match receiver.recv() {
                    Ok(event) => Some(event),
                    Err(_) => break,
                },
            };
            match event {
                Some(Event::Stop) => break,
                Some(event) => self.handle(event),
                None => {}
            }
            self.run_due(Instant::now());
        }
        self.shutdown();
    }

    fn next_deadline(&self) -> Option<Instant> {
        [with_watcher(|watcher| watcher.due_at()), self.lines.next_deadline(), self.second_probe.as_ref().map(|p| p.at)]
            .into_iter()
            .flatten()
            .min()
    }

    fn handle(&mut self, event: Event) {
        let now = Instant::now();
        match event {
            Event::Activated => self.refresh(),
            Event::Notice(pid, notice) => {
                if self.observed.as_ref().map(|(observed, _)| *observed) != Some(pid) {
                    return;
                }
                match notice {
                    Notice::FocusChanged | Notice::ValueChanged | Notice::ElementDestroyed => self.refresh(),
                    Notice::SelectionChanged => self.caret_moved(now),
                    Notice::WindowMoved | Notice::WindowResized => {
                        let actions = self.lines.moved(now);
                        self.apply(actions);
                    }
                    Notice::AppDeactivated => {
                        let actions = self.lines.left();
                        self.apply(actions);
                    }
                }
            }
            Event::Scrolled => {
                if self.lines.wants_scroll() {
                    let actions = self.lines.scrolled(now);
                    self.apply(actions);
                }
            }
            Event::Answer { token, text, suggestions } => self.answered(token, &text, suggestions),
            #[cfg(debug_assertions)]
            Event::Simulate(text) => self.simulate(&text),
            Event::Stop => {}
        }
    }

    fn run_due(&mut self, now: Instant) {
        if with_watcher(|watcher| watcher.due(now))
            && let Some(action) = with_watcher(|watcher| watcher.take_due(now))
        {
            self.run_action(action);
        }
        let actions = self.lines.tick(now);
        self.apply(actions);
        if self.second_probe.as_ref().is_some_and(|pending| now >= pending.at) {
            self.finish_second_probe();
        }
    }

    /// Reads the frontmost app's focus after a focus, text or app change.
    fn refresh(&mut self) {
        let app = self.app.clone();
        let Some(state) = app.try_state::<AppState>() else { return };
        if state.platform.accessibility() != platform::Permission::Granted {
            self.forget_app();
            return;
        }
        let Some(frontmost) = state.platform.focused_app() else { return };
        if state.platform.is_own_app(frontmost) {
            // gloss's own badge or settings are in front: the lines step
            // back, the field stays for the badge click.
            let actions = self.lines.left();
            self.apply(actions);
            return;
        }
        let app_name = state.platform.app_name(frontmost).unwrap_or_default();
        // The menu bar menu and the settings Block list show this app.
        if !app_name.trim().is_empty() {
            let changed = lock(&state.current_program).clone() != Some(app_name.clone());
            *lock(&state.current_program) = Some(app_name.clone());
            if changed {
                crate::tray::refresh(&app);
            }
        }
        if super::read_if_enabled(&app_name, &state.settings(), || ()).is_none() {
            if self.observed.is_some() || self.field.is_some() {
                log::info!("[gloss] as-you-type: skipped switched-off program {app_name:?}");
            }
            self.forget_app();
            return;
        }
        if self.observed.as_ref().map(|(pid, _)| *pid) != Some(frontmost.pid) {
            self.watch_app(frontmost.pid);
        }
        let started = Instant::now();
        let focus = geometry::read_focus();
        let read_time = started.elapsed();
        self.maybe_probe(&focus, read_time);
        self.take_focus(focus, &app_name);
    }

    fn take_focus(&mut self, focus: Focus, app_name: &str) {
        match focus {
            Focus::Field(field) => self.take_field(field, app_name),
            Focus::Unreadable { frame, text_role } => {
                self.clear_current_field();
                if text_role && self.level() == Some(Level::C) {
                    self.show_unavailable(frame);
                }
            }
            Focus::Nothing => self.clear_current_field(),
        }
    }

    fn watch_app(&mut self, pid: i32) {
        if let Some((_, old)) = self.observed.take() {
            drop_on_main(&self.app, old);
        }
        let sender = self.sender.clone();
        match observer::observe(pid, move |notice| {
            let _ = sender.send(Event::Notice(pid, notice));
        }) {
            Some(observation) => {
                self.observed = Some((pid, observation));
                log::info!("[gloss] as-you-type: observing pid {pid}");
            }
            None => log::warn!("[gloss] as-you-type: could not observe pid {pid}"),
        }
        let identity = geometry::app_identity(pid);
        // Electron builds its accessibility tree only when an assistive app
        // asks for it, as its documentation describes.
        if identity.electron && self.manual.insert(pid) {
            let accepted = geometry::enable_manual_accessibility(pid);
            log::info!("[gloss] as-you-type: asked {} for its accessibility tree ({accepted})", identity.name);
        }
        let key = AppKey { bundle: identity.bundle.clone(), version: identity.version.clone() };
        self.second_probe = None;
        self.front = Some(FrontApp { pid, identity, key });
    }

    fn level(&self) -> Option<Level> {
        let front = self.front.as_ref()?;
        lock(&LEVELS).get(&front.key)
    }

    /// Probes the app at its first focus (and after its update, which is a
    /// new version key). An app on level C is probed again once a field of it
    /// can be read.
    fn maybe_probe(&mut self, focus: &Focus, read_time: Duration) {
        let Some(front) = self.front.as_ref() else { return };
        let stored = lock(&LEVELS).get(&front.key);
        let due = match stored {
            None => true,
            Some(Level::C) => matches!(focus, Focus::Field(_)),
            Some(_) => false,
        };
        if !due || self.second_probe.as_ref().is_some_and(|pending| pending.pid == front.pid) {
            return;
        }
        let (verdict, timings) = probe_focus(focus, read_time);
        if front.identity.electron && verdict != Verdict::Level(Level::A) {
            self.second_probe =
                Some(SecondProbe { at: Instant::now() + probe::ELECTRON_SECOND_PROBE, pid: front.pid, first: verdict });
            return;
        }
        self.record(verdict, &timings);
    }

    fn finish_second_probe(&mut self) {
        let Some(pending) = self.second_probe.take() else { return };
        if self.front.as_ref().map(|front| front.pid) != Some(pending.pid) {
            return;
        }
        let started = Instant::now();
        let focus = geometry::read_focus();
        let read_time = started.elapsed();
        let (second, timings) = probe_focus(&focus, read_time);
        self.record(probe::combine(pending.first, second), &timings);
        let name = self.front.as_ref().map(|front| front.identity.name.clone()).unwrap_or_default();
        self.take_focus(focus, &name);
        // Marks counted while the probe was pending are drawn now.
        if self.level() == Some(Level::A) && !self.marks.is_empty() && !self.lines.has_marks() {
            let actions = self.lines.counted(true);
            self.apply(actions);
        }
    }

    fn record(&self, verdict: Verdict, timings: &[(&'static str, Duration)]) {
        let Some(front) = self.front.as_ref() else { return };
        match verdict {
            Verdict::Level(level) => {
                lock(&LEVELS).record(front.key.clone(), level);
                log::info!("{}", probe::log_line(&front.identity.name, &front.identity.version, level, timings));
            }
            Verdict::Retry => {}
        }
    }

    fn take_field(&mut self, field: TextField, app_name: &str) {
        let Some(state) = self.app.try_state::<AppState>() else { return };
        let now = Instant::now();
        let same_field = self.field.as_ref().is_some_and(|current| current.token == field.token);
        let previous = with_watcher(|watcher| {
            watcher.field.as_ref().filter(|current| current.token == field.token).map(|current| current.value.clone())
        });
        let text_changed = previous.as_ref().is_some_and(|previous| previous != &field.value);
        if !same_field {
            log::info!(
                "[gloss] as-you-type: focus on a text field ({} chars, editable {}, part of a long text {})",
                field.value.chars().count(),
                field.editable,
                field.slice.is_some()
            );
        }
        let actions = with_watcher(|watcher| update_focus(watcher, Some((field.value.clone(), field.token)), now));
        // A slice that moved with scrolling is not an edit by the learner.
        if let Some(previous) = previous.filter(|previous| previous != &field.value)
            && field.slice.is_none()
        {
            crate::writing::observe_text_change(field.token, &previous, &field.value, app_name, &state.settings());
        }
        keep_field(&field);
        self.field = Some(field);
        let line_actions = if !same_field {
            self.marks.clear();
            self.frame_key = None;
            self.lines.focused()
        } else if text_changed {
            self.marks.clear();
            self.lines.typed()
        } else if !self.lines.is_front() {
            self.lines.back()
        } else {
            Vec::new()
        };
        self.apply(line_actions);
        for action in actions {
            self.run_action(action);
        }
    }

    /// The caret moved: lines are measured again only when the text on
    /// screen changed with it. No Accessibility call without marks.
    fn caret_moved(&mut self, now: Instant) {
        if !self.lines.wants_scroll() {
            return;
        }
        let Some(field) = self.field.as_ref() else { return };
        let Some(current) = geometry::geometry(field) else { return };
        if self.frame_key.map(|key| key.visible_range) != Some(current.visible_range) {
            let actions = self.lines.scrolled(now);
            self.apply(actions);
        }
    }

    fn answered(&mut self, token: u64, text: &str, suggestions: Vec<Suggestion>) {
        let app = self.app.clone();
        let Some(state) = app.try_state::<AppState>() else { return };
        if !state.settings().check_as_you_type {
            return;
        }
        let raw_text = with_watcher(|watcher| {
            watcher
                .field
                .as_ref()
                .filter(|field| field.token == token && crate::text::normalize(&field.value) == text)
                .map(|field| field.value.clone())
        });
        let Some(raw_text) = raw_text else { return };
        let Some(field) = last_field().filter(|field| field.token == token) else { return };
        crate::check::remember_local_field(&field, text, suggestions.clone(), &state);
        crate::writing::complete_local_check(&app, token, text, &suggestions);
        let actions = with_watcher(|watcher| answer_field(watcher, token, &raw_text, suggestions.len()));
        for action in actions {
            self.run_action(action);
        }
        if self.field.as_ref().map(|field| field.token) != Some(token) {
            return;
        }
        self.marks = marks_for(&raw_text, &suggestions);
        let underlined = self.level() == Some(Level::A) && !self.marks.is_empty();
        let actions = self.lines.counted(underlined);
        self.apply(actions);
    }

    fn apply(&mut self, actions: Vec<LineAction>) {
        for action in actions {
            match action {
                LineAction::Hide => self.hide_lines(),
                LineAction::Measure => self.measure(),
                LineAction::Check => self.check(),
            }
        }
    }

    fn hide_lines(&mut self) {
        if self.overlay_shown {
            self.overlay_shown = false;
            let _ = self.app.run_on_main_thread(overlay::hide);
        }
    }

    /// Asks the app where the marked words are and draws the lines.
    fn measure(&mut self) {
        let now = Instant::now();
        let Some(field) = self.field.clone() else {
            self.hide_lines();
            return;
        };
        if self.level() != Some(Level::A) || !self.lines.is_front() {
            self.hide_lines();
            self.lines.drawn(0, now);
            return;
        }
        let Some(current) = geometry::geometry(&field) else {
            self.hide_lines();
            self.lines.drawn(0, now);
            return;
        };
        let offset = field.slice.unwrap_or(0);
        let units = offset + field.value.encode_utf16().count();
        let fixes = visible_fixes(&self.marks, offset, current.visible_range, units);
        let mut requests = 0usize;
        let layout = underlines::layout(&fixes, units, current.visible, |fix| {
            let pieces = underlines::split_by_lines(
                fix.start,
                fix.end,
                |index| geometry::line_for_index(&field, index),
                |line| geometry::range_for_line(&field, line),
            );
            let mut rects = Vec::new();
            for (start, end) in pieces {
                if requests >= underlines::MAX_REQUESTS {
                    break;
                }
                requests += 1;
                // No answer counts like a wrong answer.
                rects.push(geometry::bounds_for_range(&field, start, end - start).unwrap_or(Rect {
                    x: 0.0,
                    y: 0.0,
                    width: 0.0,
                    height: 0.0,
                }));
            }
            rects
        });
        self.judge_answers(&layout);
        let lines: Vec<overlay::Line> = match current.visible {
            Some(window) if self.level() == Some(Level::A) => layout
                .lines
                .iter()
                .map(|line| overlay::Line { rect: underlines::in_window(window, line.rect), tone: line.tone })
                .collect(),
            _ => Vec::new(),
        };
        self.frame_key = Some(FrameKey {
            field_token: field.token,
            visible: current.visible.map(|rect| (rect.x, rect.y, rect.width, rect.height)),
            visible_range: current.visible_range,
            text_hash: underlines::text_hash(&field.value),
        });
        let count = lines.len();
        match (count, current.visible) {
            (0, _) | (_, None) => self.hide_lines(),
            (_, Some(window)) => {
                let frame = underlines::to_appkit(window, geometry::main_screen_height());
                self.overlay_shown = true;
                let _ = self.app.run_on_main_thread(move || overlay::show(frame, &lines));
            }
        }
        log::debug!("[gloss] lines: {count} drawn after {requests} requests");
        self.lines.drawn(count, now);
    }

    /// An app that keeps answering nonsense drops to level B.
    fn judge_answers(&self, layout: &underlines::Layout) {
        let Some(front) = self.front.as_ref() else { return };
        let mut levels = lock(&LEVELS);
        if layout.lines.is_empty() && layout.rejected > 0 {
            if let Some(level) = levels.garbage(&front.key) {
                log::info!(
                    "{} (unusable positions while drawing)",
                    probe::log_line(&front.identity.name, &front.identity.version, level, &[])
                );
            }
        } else if !layout.lines.is_empty() {
            levels.good(&front.key);
        }
    }

    /// The once-a-second safety check: two cheap attributes, compared with
    /// the last measurement.
    fn check(&mut self) {
        let now = Instant::now();
        let Some(field) = self.field.clone() else {
            let actions = self.lines.checked(false, now);
            self.apply(actions);
            return;
        };
        let Some(current) = geometry::geometry(&field) else {
            // The field no longer answers: nothing may stay drawn over it.
            self.hide_lines();
            let actions = self.lines.checked(false, now);
            self.apply(actions);
            return;
        };
        // A long text read in part is read again once its slice scrolled out.
        if let Some(start) = field.slice
            && !slice_covers(start, field.value.encode_utf16().count(), current.visible_range)
        {
            self.refresh();
            return;
        }
        let key = FrameKey {
            field_token: field.token,
            visible: current.visible.map(|rect| (rect.x, rect.y, rect.width, rect.height)),
            visible_range: current.visible_range,
            text_hash: underlines::text_hash(&field.value),
        };
        let changed = self.frame_key != Some(key);
        let actions = self.lines.checked(changed, now);
        self.apply(actions);
    }

    fn run_action(&mut self, action: Action) {
        match action {
            Action::HideBadge => windows::hide_badge(&self.app),
            Action::ShowBadge { fixes, .. } => {
                self.place_badge();
                windows::show_badge(&self.app, fixes);
                let _ = self.app.emit_to("badge", "badge", fixes);
            }
            Action::Arm(_) => log::debug!("[gloss] as-you-type: check armed"),
            Action::CheckLocally => self.check_locally(),
        }
    }

    /// The badge goes to the corner of the visible part of the field.
    fn place_badge(&self) {
        let frame = self
            .field
            .as_ref()
            .and_then(geometry::geometry)
            .and_then(|current| current.visible)
            .map(|rect| (rect.x, rect.y, rect.width, rect.height))
            .or_else(|| self.field.as_ref().and_then(|field| field.frame));
        *lock(&BADGE_FRAME) = frame;
    }

    fn show_unavailable(&self, frame: Option<Rect>) {
        let Some(frame) = frame else { return };
        *lock(&BADGE_FRAME) = Some((frame.x, frame.y, frame.width, frame.height));
        windows::show_unavailable_badge(&self.app);
    }

    /// Checks the current field text in the background. Only the focused
    /// field of the app in front is read: a stale retained field must not
    /// make a password field or a new app look like the previous target.
    fn check_locally(&mut self) {
        let app = self.app.clone();
        let Some(state) = app.try_state::<AppState>() else { return };
        let Some(frontmost) = state.platform.focused_app() else { return };
        if state.platform.is_own_app(frontmost) {
            return;
        }
        let app_name = state.platform.app_name(frontmost).unwrap_or_default();
        let focus = super::read_if_enabled(&app_name, &state.settings(), geometry::read_focus);
        let Some(Focus::Field(field)) = focus else {
            log::info!("[gloss] as-you-type: no field to check");
            self.clear_current_field();
            return;
        };
        dispatch_local_check(&app, &field);
    }

    fn clear_current_field(&mut self) {
        if let Some(state) = self.app.try_state::<AppState>() {
            *lock(&state.local_field_check) = None;
        }
        *lock(&LAST_FIELD) = None;
        *lock(&BADGE_FRAME) = None;
        crate::writing::clear_observations();
        self.field = None;
        self.marks.clear();
        self.frame_key = None;
        let line_actions = self.lines.cleared();
        self.apply(line_actions);
        let actions = with_watcher(|watcher| watcher.focus(None, Instant::now()));
        for action in actions {
            self.run_action(action);
        }
    }

    /// The app is out of reach: switched off, permission gone.
    fn forget_app(&mut self) {
        self.clear_current_field();
        if let Some((_, old)) = self.observed.take() {
            drop_on_main(&self.app, old);
        }
        self.front = None;
        self.second_probe = None;
    }

    #[cfg(debug_assertions)]
    fn simulate(&mut self, text: &str) {
        // The test uses the field the watcher last saw when the focused one is
        // gloss's own window.
        let focused = match geometry::read_focus() {
            Focus::Field(field) => Some(field),
            _ => None,
        };
        let Some(field) = focused.or_else(last_field) else {
            log::info!("[gloss] as-you-type: no focused text field to test");
            return;
        };
        log::info!("[gloss] as-you-type: test input of {} characters", text.chars().count());
        let actions = with_watcher(|watcher| watcher.focused_for_test(text, &field, Instant::now()));
        if self.field.as_ref().map(|current| current.token) != Some(field.token) {
            let line_actions = self.lines.focused();
            self.apply(line_actions);
        }
        self.field = Some(field.clone());
        dispatch_local_check(&self.app, &field);
        keep_field(&field);
        for action in actions {
            self.run_action(action);
        }
    }

    fn shutdown(&mut self) {
        self.hide_lines();
        if let Some((_, old)) = self.observed.take() {
            drop_on_main(&self.app, old);
        }
    }
}

/// The observer's callback runs on the main thread; it is removed there so
/// its context is never freed during a call.
fn drop_on_main(app: &AppHandle, observation: observer::Observation) {
    let _ = app.run_on_main_thread(move || drop(observation));
}

/// What the probe sees in the focused element: the text, the bounds of the
/// character at the caret and of the first visible word, with timings.
fn probe_focus(focus: &Focus, read_time: Duration) -> (Verdict, Vec<(&'static str, Duration)>) {
    let mut timings = vec![("text", read_time)];
    let reading = match focus {
        Focus::Nothing => Reading {
            text_role: false,
            text_units: None,
            visible: None,
            caret: Asked::NotAsked,
            word: Asked::NotAsked,
            screens: Vec::new(),
        },
        Focus::Unreadable { text_role, .. } => Reading {
            text_role: *text_role,
            text_units: None,
            visible: None,
            caret: Asked::NotAsked,
            word: Asked::NotAsked,
            screens: Vec::new(),
        },
        Focus::Field(field) => {
            let offset = field.slice.unwrap_or(0);
            let units = field.value.encode_utf16().count();
            let current = geometry::geometry(field);
            let visible_range = current.and_then(|current| current.visible_range);
            // Local (slice) bounds of the text on screen.
            let (from, to) = visible_range
                .map(|(start, length)| (start.saturating_sub(offset), (start + length).saturating_sub(offset)))
                .unwrap_or((0, units));
            let mut ask = |what: &'static str, range: Option<(usize, usize)>| match range {
                None => Asked::NotAsked,
                Some((start, end)) => {
                    let started = Instant::now();
                    let answer = geometry::bounds_for_range(field, start + offset, end - start);
                    timings.push((what, started.elapsed()));
                    answer.map_or(Asked::Missing, Asked::Got)
                }
            };
            // The caret is measured only while it is on screen.
            let caret_range = field
                .selection
                .and_then(|(caret, _)| caret.checked_sub(offset))
                .filter(|caret| visible_range.is_none() || (*caret >= from && *caret <= to))
                .and_then(|caret| probe::caret_probe_range(&field.value, caret));
            let caret = ask("caret", caret_range);
            let word = ask("word", probe::first_word(&field.value, from, to));
            Reading {
                text_role: true,
                text_units: Some(units),
                visible: current.and_then(|current| current.visible),
                caret,
                word,
                screens: geometry::screens(),
            }
        }
    };
    (probe::judge(&reading), timings)
}

/// The marks of a local check, moved from the normalized text the checker
/// saw to the raw text of the field, with the extension's colours.
fn marks_for(raw_text: &str, suggestions: &[Suggestion]) -> Vec<Fix> {
    let map = PositionMap::new(raw_text);
    suggestions
        .iter()
        .filter_map(|suggestion| {
            let (start, end) = map.raw_range(suggestion.start, suggestion.end)?;
            let tone = match suggestion.category {
                SuggestionCategory::Style => Tone::Style,
                SuggestionCategory::Error | SuggestionCategory::Expression => Tone::Error,
            };
            Fix::new(start, end).map(|fix| fix.with_tone(tone))
        })
        .collect()
}

/// Marks shifted to field offsets and limited to the text on screen.
fn visible_fixes(marks: &[Fix], offset: usize, visible_range: Option<(usize, usize)>, units: usize) -> Vec<Fix> {
    let (from, to) = visible_range.map(|(start, length)| (start, start + length)).unwrap_or((0, units));
    marks
        .iter()
        .map(|fix| Fix { start: fix.start + offset, end: fix.end + offset, tone: fix.tone })
        .filter(|fix| fix.end > from && fix.start < to)
        .collect()
}

/// Whether a slice read at `start` still holds the text on screen.
fn slice_covers(start: usize, length: usize, visible_range: Option<(usize, usize)>) -> bool {
    visible_range.is_none_or(|(location, visible)| location >= start && location + visible <= start + length)
}

fn keep_field(field: &TextField) {
    *lock(&LAST_FIELD) = Some(field.clone());
}

fn dispatch_local_check(app: &AppHandle, field: &TextField) {
    let text = field.value.clone();
    if text.trim().is_empty() || text.chars().count() > MAX_CHARS {
        return;
    }
    let is_armed = with_watcher(|watcher| {
        watcher.field.as_ref().is_some_and(|watched| watched.token == field.token && watched.value == text)
    });
    if !is_armed {
        return;
    }
    keep_field(field);
    log::info!("[gloss] as-you-type: local check for {} characters", text.chars().count());
    if let Err(error) = app.emit_to(
        "settings",
        "automatic-local-check",
        LocalCheckRequest { token: field.token, text: crate::text::normalize(&text) },
    ) {
        log::info!("[gloss] as-you-type: local checker is unavailable ({error})");
    }
}

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct LocalCheckRequest {
    token: u64,
    text: String,
}

/// The settings webview runs Harper in a worker and returns plain suggestions.
pub fn complete_local_check(_app: &AppHandle, token: u64, text: String, suggestions: Vec<Suggestion>) {
    send(Event::Answer { token, text, suggestions });
}

// Reading the same AX element again must preserve both the pending debounce
// and the checked result. Only changed text restarts the wait.
fn update_focus(watcher: &mut Watcher, value: Option<(String, u64)>, now: Instant) -> Vec<Action> {
    let same = match (&value, watcher.field.as_ref()) {
        (Some((_, token)), Some(field)) => field.token == *token,
        (None, None) => true,
        _ => false,
    };
    if !same {
        watcher.focus(value, now)
    } else if let Some((text, _)) = value {
        watcher.typed(text, now)
    } else {
        Vec::new()
    }
}

fn answer_field(watcher: &mut Watcher, token: u64, text: &str, fixes: usize) -> Vec<Action> {
    if !watcher.shows(token) {
        return Vec::new();
    }
    watcher.answered(text, fixes)
}

/// Manual test hook: treats `text` as the typed value of the frontmost text
/// field, the same way a value notification does. Used by the owner check and
/// the documentation; the normal path never calls it.
#[cfg(debug_assertions)]
pub fn simulate_typing(_app: &AppHandle, text: &str) {
    if !send(Event::Simulate(text.to_owned())) {
        log::info!("[gloss] as-you-type: the field reader is not running");
    }
}

/// The learner clicked the badge: open the panel with the current field.
pub fn badge_click(app: &AppHandle) {
    let Some(field) = last_field() else { return };
    // Part of a long text cannot be corrected through the whole-field panel.
    if field.slice.is_some() {
        log::info!("[gloss] as-you-type: the panel does not open for part of a long text");
        return;
    }
    windows::hide_badge(app);
    crate::check::open_field(app, field);
}

pub fn last_field() -> Option<TextField> {
    lock(&LAST_FIELD).clone()
}

/// The visible part of the field the badge belongs to, in Accessibility points.
pub fn badge_frame() -> Option<(f64, f64, f64, f64)> {
    lock(&BADGE_FRAME).or_else(|| last_field().and_then(|field| field.frame))
}

/// Re-reads the setting after it changed in the settings window.
pub fn settings_changed(app: &AppHandle) {
    let state = app.state::<AppState>();
    if state.settings().check_as_you_type {
        start(app);
    } else {
        *lock(&state.local_field_check) = None;
        stop_reader(app);
        windows::hide_badge(app);
    }
}

/// Stops Accessibility reads and removes the badge after permission is revoked.
pub fn stop_for_permission(app: &AppHandle) {
    stop_reader(app);
    *lock(&app.state::<AppState>().local_field_check) = None;
    crate::writing::clear_observations();
    windows::hide_badge(app);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auto_check::DEBOUNCE;

    fn suggestion(start: usize, end: usize, category: SuggestionCategory) -> Suggestion {
        Suggestion {
            id: format!("{start}"),
            source: "local".into(),
            category,
            start,
            end,
            original: String::new(),
            replacement: String::new(),
            reason: String::new(),
            meaning_change: false,
            meaning: None,
            ipa: None,
        }
    }

    #[test]
    fn marks_move_from_normalized_to_raw_text_with_the_extension_colours() {
        // The app holds Windows line endings; the checker saw "\n" only.
        let raw = "Hi.\r\n\r\nShe go to work. Their is time.";
        let normalized = crate::text::normalize(raw);
        let go = normalized.find("go").unwrap();
        let their = normalized.find("Their is").unwrap();
        let marks = marks_for(
            raw,
            &[
                suggestion(go, go + 2, SuggestionCategory::Error),
                suggestion(their, their + 8, SuggestionCategory::Style),
            ],
        );
        let raw_go = raw.find("go").unwrap();
        let raw_their = raw.find("Their is").unwrap();
        assert_eq!(
            marks,
            vec![
                Fix { start: raw_go, end: raw_go + 2, tone: Tone::Error },
                Fix { start: raw_their, end: raw_their + 8, tone: Tone::Style },
            ]
        );
    }

    #[test]
    fn marks_off_screen_are_not_measured() {
        let marks = [Fix::new(3, 5).unwrap(), Fix::new(400, 410).unwrap(), Fix::new(900, 905).unwrap()];
        // A slice starting at 10 000; the screen shows 10 350..10 700.
        let visible = visible_fixes(&marks, 10_000, Some((10_350, 350)), 11_000);
        assert_eq!(visible, vec![Fix { start: 10_400, end: 10_410, tone: Tone::Error }]);
        // Without a visible range every mark is a candidate.
        assert_eq!(visible_fixes(&marks, 0, None, 1_000).len(), 3);
    }

    #[test]
    fn a_slice_is_read_again_once_the_screen_leaves_it() {
        assert!(slice_covers(10_000, 6_000, Some((11_000, 3_000))));
        assert!(!slice_covers(10_000, 6_000, Some((15_000, 3_000))));
        assert!(!slice_covers(10_000, 6_000, Some((9_000, 500))));
        assert!(slice_covers(10_000, 6_000, None));
    }

    #[test]
    fn late_responses_never_relabel_another_field_or_newer_text() {
        let mut watcher = Watcher::default();
        let now = Instant::now();
        watcher.focus(Some(("He go.".into(), 8)), now);
        assert!(answer_field(&mut watcher, 7, "He go.", 2).is_empty());
        assert_eq!(watcher.badge_text(), None);
        watcher.typed("He went.".into(), now);
        assert!(answer_field(&mut watcher, 8, "He go.", 2).is_empty());
        assert_eq!(watcher.badge_text(), None);
    }

    #[test]
    fn repeated_focus_reads_preserve_the_debounce_and_finished_badge() {
        let mut watcher = Watcher::default();
        let t0 = Instant::now();
        let field = || Some(("He go home.".to_owned(), 7));
        update_focus(&mut watcher, field(), t0);
        assert!(update_focus(&mut watcher, field(), t0 + Duration::from_millis(100)).is_empty());
        assert!(update_focus(&mut watcher, field(), t0 + DEBOUNCE).is_empty());
        assert_eq!(watcher.take_due(t0 + DEBOUNCE), Some(Action::CheckLocally));
        watcher.answered("He go home.", 1);
        assert!(update_focus(&mut watcher, field(), t0 + Duration::from_secs(2)).is_empty());
        assert_eq!(watcher.badge_text().as_deref(), Some("1"));
        assert_eq!(watcher.take_due(t0 + Duration::from_secs(5)), None);
    }

    #[test]
    fn changed_text_from_a_focus_read_restarts_the_debounce() {
        let mut watcher = Watcher::default();
        let t0 = Instant::now();
        update_focus(&mut watcher, Some(("He go".into(), 7)), t0);
        let later = t0 + Duration::from_millis(200);
        let actions = update_focus(&mut watcher, Some(("He go home.".into(), 7)), later);
        assert_eq!(actions, vec![Action::HideBadge, Action::Arm(DEBOUNCE)]);
        assert!(!watcher.due(t0 + DEBOUNCE));
        assert_eq!(watcher.take_due(later + DEBOUNCE), Some(Action::CheckLocally));
    }
}
