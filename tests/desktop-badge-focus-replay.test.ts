import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

function rustcPresent(): boolean {
  try {
    execFileSync("rustc", ["--version"], { stdio: "pipe", timeout: 30_000 });
    return true;
  } catch {
    return false;
  }
}

const HAS_RUSTC = rustcPresent();

// Red/green replay for the badge-click focus loss, without cargo: the four
// production decision methods are extracted verbatim from runtime.rs into a
// tiny Reader shell (native/state stubs only) and compiled with rustc.
// The parent runs this on the baseline (red: the pending source-front click
// clears) and again after the runtime fix (green), before the single full
// cargo test run.
const RUNTIME_RS = join(
  __dirname,
  "../desktop/src-tauri/src/auto_check/runtime.rs",
);

const LINES_RS = join(
  __dirname,
  "../desktop/src-tauri/src/auto_check/lines.rs",
);

const MACOS_RS = join(__dirname, "../desktop/src-tauri/src/platform/macos.rs");

const EXTRACTED_METHODS = [
  "badge_press_pending",
  "validated_badge_press",
  "preserve_missing_focus",
  "take_missing_focus",
  "source_pressed",
] as const;

it("captures real source input before the compact has opened", () => {
  const source = readFileSync(RUNTIME_RS, "utf8");
  const from = source.indexOf("pub fn start(");
  expect(from).toBeGreaterThanOrEqual(0);
  const start = source.slice(from, source.indexOf("\n}\n", from));
  // A source click must cancel our pending press even in a badge-only session.
  // rustfmt may put the early return on its own lines.
  expect(start.match(/if lock\(&LAST_FIELD\)\.is_none\(\)\s*\{\s*return;\s*\}/gu)).toHaveLength(2);
  expect(start).not.toContain("if !compact_is_open()");
  expect(start.match(/Event::SourcePressed \{ pid, at, pointer: (?:true|false) \}/gu)).toHaveLength(2);
});

/// Extracts `fn name ... { ... }` verbatim. The production methods are all
/// conventionally formatted, so the body ends at the first newline-indented
/// four-space closing brace after the opening one.
function extractMethod(source: string, name: string): string {
  const marker = `    fn ${name}(`;
  const start = source.indexOf(marker);
  if (start < 0) {
    throw new Error(`production method not found: ${name}`);
  }
  const open = source.indexOf("{", start);
  const close = source.indexOf("\n    }", open);
  if (open < 0 || close < 0) {
    throw new Error(`production method has no conventional body: ${name}`);
  }
  return source.slice(start, close + "\n    }".length);
}

function extractPublicMethod(source: string, name: string): string {
  const start = source.indexOf(`    pub fn ${name}<`);
  if (start < 0) {
    throw new Error(`production focus method not found: ${name}`);
  }
  const open = source.indexOf("{", start);
  const close = source.indexOf("\n    }", open);
  if (open < 0 || close < 0) {
    throw new Error(`production focus method has no conventional body: ${name}`);
  }
  return source.slice(start, close + "\n    }".length);
}

/// Extracts the production AX target decision and its saved-selection gate.
/// Before target classification existed, the legacy bodies below returned
/// `Focus::Nothing` for both an absent element and a refused target.
function extractTargetReader(): string {
  const source = readFileSync(MACOS_RS, "utf8");
  const targetMarker = "    pub fn read_focus_from_checked_with_target<";
  if (source.indexOf(targetMarker) < 0) {
    return `fn read_focus_from_checked_with_target<T: Clone, R>(
    meta: &NodeMeta,
    root: T,
    nothing: R,
    _focused_without_field: impl FnOnce() -> R,
    mut read: impl FnMut(T) -> R,
    mut fallback: impl FnMut(T) -> Option<T>,
    is_unreadable: impl Fn(&R) -> bool,
) -> R {
    if node_is_secure(meta) || is_control_role(&meta.role) { return nothing; }
    if !root_is_self(meta) { return match fallback(root) { Some(target) => read(target), None => nothing }; }
    if is_plain_text_role(&meta.role) {
        let verdict = read(root.clone());
        if is_unreadable(&verdict) { return match fallback(root) { Some(target) => read(target), None => nothing }; }
        return verdict;
    }
    read(root)
}

fn read_selected_focus<T: Clone, R>(
    selected: Option<T>,
    secure: impl FnOnce(&T) -> bool,
    owned: impl FnOnce(&T) -> bool,
    nothing: R,
    focused_without_field: impl FnOnce() -> R,
    meta: impl FnOnce(&T) -> NodeMeta,
    read: impl FnMut(T) -> R,
    fallback: impl FnMut(T) -> Option<T>,
    is_unreadable: impl Fn(&R) -> bool,
) -> R {
    let Some(selected) = selected else { return nothing };
    if secure(&selected) || owned(&selected) { return nothing; }
    read_focus_from_checked_with_target(&meta(&selected), selected, nothing, focused_without_field, read, fallback, is_unreadable)
}`;
  }
  return [
    extractPublicMethod(source, "read_focus_from_checked_with_target"),
    extractPublicMethod(source, "read_selected_focus"),
  ].join("\n\n");
}

function extractConst(source: string): string {
  const match = source.match(/const BADGE_PRESS_WINDOW: Duration = ([^;]+);/);
  if (!match) {
    throw new Error("BADGE_PRESS_WINDOW const not found");
  }
  return `const BADGE_PRESS_WINDOW: Duration = ${match[1]};`;
}

/// Extracts the badge drag decisions verbatim: the flag static and every free
/// function that sets or reads it near `badge_dragging`. Helpers added for a
/// completed drag belong in that block.
function extractDragFlag(source: string): string {
  const flag = source.match(/static BADGE_DRAGGING: [^\n]+;/);
  const armed = source.match(/static BADGE_RETURN_ARMED:[\s\S]*?;/)?.[0]
    ?? "static BADGE_RETURN_ARMED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);";
  const until = source.match(/static BADGE_FOCUS_RETURN_UNTIL:[^\n]+;/)?.[0];
  const start = source.indexOf("/// The badge drag started");
  const last = source.indexOf(until ? "fn badge_focus_return_until(" : "fn badge_dragging(", start);
  const end = source.indexOf("\n}", last);
  if (!flag || start < 0 || last < 0 || end < 0) {
    throw new Error("BADGE_DRAGGING block not found");
  }
  const slot = until ?? [
    "static BADGE_FOCUS_RETURN_PENDING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);",
    "fn set_badge_focus_return(at: Option<Instant>) {",
    "    BADGE_FOCUS_RETURN_PENDING.store(at.is_some(), std::sync::atomic::Ordering::SeqCst);",
    "}",
    "fn badge_focus_return_until() -> Option<Instant> {",
    "    BADGE_FOCUS_RETURN_PENDING.load(std::sync::atomic::Ordering::SeqCst).then(Instant::now)",
    "}",
  ].join("\n");
  return [flag[0], armed, slot, source.slice(start, end + 2)].join("\n\n");
}

/// Extracts the draw-report fence verbatim: the pure function that decides
/// whether a native draw answer still describes the overlay on screen.
/// Legacy fallback for a source without the draw fence: no draw answer is
/// current, so the replay reaches the behaviour assertions instead of a
/// missing-API error.
const LEGACY_DRAW_FENCE = `fn draw_report_current(_latest: u64, _reported: u64, _field_now: Option<u64>, _reported_field: u64) -> bool {
    false
}`;

function extractDrawFence(source: string): string {
  const start = source.indexOf("fn draw_report_current(");
  const end = source.indexOf("\n}", start);
  if (start < 0 || end < 0) {
    return LEGACY_DRAW_FENCE;
  }
  return source.slice(start, end + 2);
}

/// The one line that arms the return when the compact closes by the source,
/// extracted verbatim from the production close path. Without it a source
/// activation that closes the suggestions first would never open the window.
/// Legacy source (no arm): nothing is added, which is the baseline behaviour.
function extractCloseArm(source: string): string {
  const close = source.indexOf("    fn close_compact(&mut self");
  const arm = source.indexOf("if reason == CompactHideReason::SourceClickedOrTyped {", close);
  const end = arm < 0 ? -1 : source.indexOf("\n        }", arm);
  if (close < 0 || arm < 0 || end < 0) {
    return "";
  }
  return source.slice(arm, end + "\n        }".length);
}

/// The production `take_field` prefix, verbatim: everything after the
/// `let now` line up to the first statement that logs and applies the field.
/// It holds the same-field decision and the badge-return reset, so the replay
/// runs the exact code the reader runs for a field read.
function extractTakeFieldPrefix(source: string): string {
  const start = source.indexOf("    fn take_field(&mut self");
  const now = source.indexOf("        let now = Instant::now();\n", start);
  const end = source.indexOf("        if !same_field {\n", now);
  if (start < 0 || now < 0 || end < 0) {
    throw new Error("take_field prefix not found");
  }
  return source.slice(now + "        let now = Instant::now();\n".length, end);
}

/// A method that may be missing from a legacy source: the verbatim body when
/// present, otherwise the documented legacy stand-in.
function extractOptionalMethod(source: string, name: string, legacy: string): string {
  return source.includes(`    fn ${name}(`) ? extractMethod(source, name) : legacy;
}

/// Extracts the whole `lines.rs` state machine verbatim (constants, the
/// `LineAction` enum and the `Lines` impl). It has no platform dependencies,
/// so the replay can drive underlines visibility without a stub copy.
function extractLines(): string {
  const source = readFileSync(LINES_RS, "utf8");
  const start = source.indexOf("pub const MOVE_SETTLE");
  const end = source.indexOf("#[cfg(test)]\nmod tests", start);
  if (start < 0 || end < 0) {
    throw new Error("lines.rs state machine not found");
  }
  // This program is a test too, so it keeps the methods only tests call.
  return source.slice(start, end).replaceAll("    #[cfg(test)]\n", "").trimEnd();
}

function shellRuntime(extraScenarios = ""): string {
  const source = readFileSync(RUNTIME_RS, "utf8");
  const methods = [
    ...EXTRACTED_METHODS.map((name) => extractMethod(source, name)),
    ...(source.includes("fn preserve_badge_return_focus(") ? [extractMethod(source, "preserve_badge_return_focus")] : []),
    extractOptionalMethod(source, "badge_return_deadline", "    fn badge_return_deadline(&self, _now: Instant) -> Option<Instant> { None }"),
    // Native press adoption is new; a legacy source has no such method and
    // keeps its own pending decision (documented stand-ins).
    extractOptionalMethod(source, "adopt_native_badge_press", "    fn adopt_native_badge_press(&mut self, _now: Instant) {}"),
    extractOptionalMethod(
      source,
      "is_suggestion_press",
      "    fn is_suggestion_press(&self, number: i64) -> bool { windows::is_suggestion_window_number(number) }",
    ),
  ].join("\n\n");
  const window = extractConst(source);
  const dragFlag = extractDragFlag(source);
  const closeArm = extractCloseArm(source);
  const drawFence = extractDrawFence(source);
  const takePrefix = extractTakeFieldPrefix(source);
  const targetReader = extractTargetReader();
  return `// Generated replay shell: the production decision methods below are
// extracted verbatim from auto_check/runtime.rs, and the underlines state
// machine from auto_check/lines.rs, at test time. The focus target reader is
// also extracted from platform/macos.rs. Every other item in this file is a
// stub (simplified fields, dummy lock, scripted platform and native events).
// The badge and card windows are focusable:false (the panel takes focus
// instead), so a suggestion-surface press is only ever identified by its
// recorded native window number.
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

${window}

${dragFlag}

${drawFence}

/// The watcher record take_field compares the next read with. Production keeps
/// it in WATCHER with the same shape and the same get-or-insert access.
struct Watcher {
    field: Option<TextField>,
}

static WATCHER: Mutex<Option<Watcher>> = Mutex::new(None);

fn with_watcher<T>(change: impl FnOnce(&mut Watcher) -> T) -> T {
    let mut slot = lock(&WATCHER);
    change(slot.get_or_insert_with(|| Watcher { field: None }))
}

fn same_field_element(current: &TextField, next: &TextField) -> Option<bool> {
    Some(current.token == next.token)
}

${extractLines()}

#[derive(Clone, Copy, PartialEq, Debug)]
struct Rect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[allow(dead_code)]
#[derive(Clone, Copy, PartialEq, Debug)]
enum Focus {
    Nothing,
    Unreadable { frame: Option<Rect>, text_role: bool },
}

pub struct NodeMeta {
    role: String,
    secure: bool,
    root_self: bool,
}

#[allow(dead_code)]
fn node_is_secure(meta: &NodeMeta) -> bool { meta.secure }
#[allow(dead_code)]
fn is_control_role(role: &str) -> bool { role == "AXButton" }
#[allow(dead_code)]
fn root_is_self(meta: &NodeMeta) -> bool { meta.root_self }
#[allow(dead_code)]
fn is_plain_text_role(role: &str) -> bool { role == "AXTextField" || role == "AXTextArea" }

${targetReader}

#[derive(Clone, Debug)]
struct TextField {
    token: u64,
    value: String,
    editable: bool,
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Level {
    C,
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum CompactHideReason {
    FocusLost,
    Privacy,
    SourceClickedOrTyped,
}

impl CompactHideReason {
    fn as_str(&self) -> &'static str {
        match self {
            CompactHideReason::FocusLost => "focus-lost",
            CompactHideReason::Privacy => "privacy",
            CompactHideReason::SourceClickedOrTyped => "source-click-or-type",
        }
    }
}

static BADGE_FRAME: Mutex<Option<(f64, f64, f64, f64)>> = Mutex::new(None);
// The visible fix count, cleared with the frame by the production
// clear_current_field path (that path calls set_badge(None)).
static BADGE_COUNT: Mutex<Option<usize>> = Mutex::new(None);

fn lock<T>(slot: &Mutex<T>) -> MutexGuard<'_, T> {
    slot.lock().unwrap()
}

mod events {
    use std::sync::Mutex;
    use std::time::Instant;

    static SCRIPTED: Mutex<Option<(Instant, f64, f64, i64)>> = Mutex::new(None);

    pub fn script_press(number: i64) {
        *SCRIPTED.lock().unwrap() = Some((Instant::now(), 1.0, 2.0, number));
    }

    pub fn take_local_press() -> Option<(Instant, f64, f64, i64)> {
        SCRIPTED.lock().unwrap().take()
    }

    pub fn local_press() -> Option<(Instant, f64, f64, i64)> {
        *SCRIPTED.lock().unwrap()
    }

    pub fn discard_local_press_through(at: Instant) {
        let mut record = SCRIPTED.lock().unwrap();
        if record.is_some_and(|(captured, _, _, _)| captured <= at) {
            *record = None;
        }
    }
}

/// Minimal compact policy surface for the extracted source_pressed method.
/// The drag-return scenario keeps the compact closed, so the press policy is
/// not reached; the real policy lives in auto_check/compact_policy.rs.
mod compact_policy {
    use super::CompactHideReason;

    #[derive(Clone, Copy, PartialEq, Debug)]
    pub struct PressSnapshot {
        pub compact_open: bool,
        pub source_pid: Option<i32>,
        pub observed_pid: Option<i32>,
        pub origin_pid: Option<i32>,
        pub current_pid: Option<i32>,
        pub current_is_own: bool,
    }

    pub fn press_closes(snap: PressSnapshot) -> Option<CompactHideReason> {
        if !snap.compact_open || snap.current_is_own {
            return None;
        }
        let (Some(origin), Some(current)) = (snap.origin_pid, snap.current_pid) else { return None };
        if origin == current && (snap.source_pid == Some(origin) || snap.observed_pid == Some(origin)) {
            Some(CompactHideReason::SourceClickedOrTyped)
        } else {
            None
        }
    }
}

mod windows {
    use std::sync::Mutex;

    static RECORDED: Mutex<Vec<i64>> = Mutex::new(Vec::new());

    pub fn record(numbers: &[i64]) {
        *RECORDED.lock().unwrap() = numbers.to_vec();
    }

    pub fn recorded_badge_window_number() -> Option<i64> {
        RECORDED.lock().unwrap().first().copied().filter(|known| *known != 0)
    }

    /// Exact native predicate stub: only exact nonzero recorded
    /// suggestion-surface numbers (badge, card, panel) match, mirroring
    /// matches_recorded_suggestion_number.
    pub fn is_suggestion_window_number(number: i64) -> bool {
        number != 0 && RECORDED.lock().unwrap().iter().any(|known| *known != 0 && *known == number)
    }
}

#[derive(Clone, Copy)]
struct FocusedApp {
    pid: i32,
}

struct Platform {
    front: Option<i32>,
    own_pid: i32,
}

impl Platform {
    fn focused_app(&self) -> Option<FocusedApp> {
        self.front.map(|pid| FocusedApp { pid })
    }

    fn is_own_app(&self, app: FocusedApp) -> bool {
        app.pid == self.own_pid
    }
}

struct State {
    platform: Platform,
    allowed: bool,
}

struct CardShell {
    token: Option<u64>,
}

impl CardShell {
    fn open_token(&self) -> Option<u64> {
        self.token
    }
}

struct HoverShell {
    token: Option<u64>,
}

impl HoverShell {
    fn open_token(&self) -> Option<u64> {
        self.token
    }
}

#[derive(Default)]
struct HideContext {
    same_element: Option<bool>,
}

struct Reader {
    hide_context: HideContext,
    field: Option<TextField>,
    compact_open: bool,
    hover: HoverShell,
    cards: CardShell,
    badge_press_at: Option<Instant>,
    badge_return_recheck_at: Option<Instant>,
    compact_source_pid: Option<i32>,
    field_pid: Option<i32>,
    observed: Option<i32>,
    own_key: bool,
    source_ok: Option<bool>,
    non_sugg: bool,
    state: State,
    cleared: Option<&'static str>,
    privacy_cleared: bool,
    unavailable_shown: bool,
}

impl Reader {
    fn session(compact_open: bool) -> Self {
        *lock(&BADGE_FRAME) = Some((10.0, 10.0, 400.0, 40.0));
        *lock(&BADGE_COUNT) = Some(3);
        Self {
            hide_context: HideContext::default(),
            field: Some(TextField { token: 7, value: "She go to school.".to_owned(), editable: true }),
            compact_open,
            hover: HoverShell { token: None },
            cards: CardShell { token: Some(3) },
            badge_press_at: None,
            badge_return_recheck_at: None,
            compact_source_pid: compact_open.then_some(100),
            field_pid: Some(100),
            observed: Some(100),
            own_key: false,
            source_ok: Some(true),
            non_sugg: false,
            state: State {
                platform: Platform { front: Some(100), own_pid: 999 },
                allowed: true,
            },
            cleared: None,
            privacy_cleared: false,
            unavailable_shown: false,
        }
    }

    fn with_state<R>(&self, read: impl FnOnce(&State) -> R) -> Option<R> {
        Some(read(&self.state))
    }

    fn own_key_now(&self) -> bool {
        self.own_key
    }

    fn source_check(&self) -> Option<bool> {
        self.source_ok
    }

    fn non_suggestion_focused(&self) -> bool {
        self.non_sugg
    }

    fn observed_pid(&self) -> Option<i32> {
        self.observed
    }

    fn fresh_writing_allowed(&self, _app_name: &str) -> bool {
        self.state.allowed
    }

    fn close_compact(&mut self, reason: CompactHideReason) {
        self.compact_open = false;
        self.compact_source_pid = None;
        ${closeArm}
    }

    fn security_clear(&mut self) {
        self.privacy_cleared = true;
        self.field = None;
        self.compact_open = false;
        lock(&BADGE_FRAME).take();
        lock(&BADGE_COUNT).take();
        self.badge_press_at = None;
        BADGE_RETURN_ARMED.store(false, std::sync::atomic::Ordering::SeqCst);
        set_badge_focus_return(None);
    }

    fn denied_clear(&mut self) {
        // This fake models a hard platform denial. The production decision
        // also has a separate, soft ownership path covered by native tests.
        self.security_clear();
    }

    fn clear_current_field(&mut self, reason: CompactHideReason) {
        self.cleared = Some(reason.as_str());
        self.field = None;
        self.compact_open = false;
        lock(&BADGE_FRAME).take();
        lock(&BADGE_COUNT).take();
        self.badge_press_at = None;
        BADGE_RETURN_ARMED.store(false, std::sync::atomic::Ordering::SeqCst);
        set_badge_focus_return(None);
    }

    /// The later looks for a lost focus are timers; native tests cover them.
    fn arm_focus_retry(&mut self, _pid: i32, _attempt: usize, _now: Instant) {}

    fn level(&self) -> Option<Level> {
        Some(Level::C)
    }

    fn show_unavailable(&mut self, _frame: Option<Rect>) {
        self.unavailable_shown = true;
    }

    /// The production take_field prefix, verbatim: the same-field decision and
    /// the badge-return reset. The watcher record that production update_focus
    /// writes right after it is shown as one statement.
    fn take_field_decision(&mut self, field: TextField) -> (bool, bool) {
        let now = Instant::now();
${takePrefix}
        with_watcher(|watcher| watcher.field = Some(field.clone()));
        (same_field, text_changed)
    }

${methods}
}

fn check(label: &str, held: bool) {
    assert!(held, "replay scenario failed: {label}");
    println!("replay ok: {label}");
}

fn main() {
    BADGE_DRAGGING.store(false, std::sync::atomic::Ordering::SeqCst);
    BADGE_RETURN_ARMED.store(false, std::sync::atomic::Ordering::SeqCst);
    set_badge_focus_return(None);
    // 1. The logged order: native badge press pending, source still front,
    // no key window, then FocusChanged reading Nothing (our own click).
    // The frame must survive so the late command can open over the badge.
    let mut kept = Reader::session(false);
    kept.badge_press_at = Some(Instant::now());
    kept.take_missing_focus("Src", None);
    check(
        "pending source-front click preserves the field",
        kept.field.as_ref().is_some_and(|field| field.token == 7),
    );
    check("pending source-front click preserves the frame", lock(&BADGE_FRAME).is_some());
    check("pending source-front click records no clear", kept.cleared.is_none());

    windows::record(&[111, 222, 333]);
    // 1b. A fresh native card press is discovered through the exact
    // suggestion-surface predicate and keeps the session the same way.
    events::script_press(222);
    let mut card = Reader::session(false);
    card.take_missing_focus("Src", None);
    check(
        "fresh native card press preserves the field",
        card.field.as_ref().is_some_and(|field| field.token == 7),
    );
    check("fresh native card press preserves the frame", lock(&BADGE_FRAME).is_some());
    // 1c. A press from any other window is not ours and clears.
    events::script_press(999);
    let mut foreign = Reader::session(false);
    foreign.take_missing_focus("Src", None);
    check("foreign window press clears the field", foreign.field.is_none());

    // 1d. Post-open provenance: an open compact with a pending press
    // survives the source Nothing read after our own click.
    let mut open = Reader::session(true);
    open.badge_press_at = Some(Instant::now());
    open.take_missing_focus("Src", None);
    check("post-open pending press keeps the compact", open.compact_open);
    check(
        "post-open pending press keeps the field",
        open.field.as_ref().is_some_and(|field| field.token == 7),
    );
    // 1e. An expired press on an open compact retains nothing.
    let mut exp = Reader::session(true);
    exp.badge_press_at = Some(Instant::now() - BADGE_PRESS_WINDOW - Duration::from_millis(10));
    exp.take_missing_focus("Src", None);
    check("expired press on an open compact closes it", !exp.compact_open);
    check("expired press on an open compact clears the field", exp.field.is_none());

    // 2. A real missing focus with no press and no key still clears.
    let mut lost = Reader::session(false);
    lost.cards.token = None;
    lost.take_missing_focus("Src", None);
    check("real missing focus clears the field", lost.field.is_none());
    check("real missing focus clears the frame", lock(&BADGE_FRAME).is_none());

    // 3. A real move to another app clears even with a pending press.
    let mut moved = Reader::session(false);
    moved.badge_press_at = Some(Instant::now());
    moved.state.platform.front = Some(300);
    moved.take_missing_focus("Other", None);
    check("other front clears the field despite a pending press", moved.field.is_none());
    check("other front clears the frame despite a pending press", lock(&BADGE_FRAME).is_none());

    // 4. An expired (aborted) press retains nothing.
    let mut stale = Reader::session(false);
    stale.badge_press_at = Some(Instant::now() - BADGE_PRESS_WINDOW - Duration::from_millis(10));
    stale.take_missing_focus("Src", None);
    check("expired press clears the field", stale.field.is_none());

    // 5. A denied surface is a privacy boundary, whatever is pending.
    let mut denied = Reader::session(false);
    denied.badge_press_at = Some(Instant::now());
    denied.state.allowed = false;
    denied.take_missing_focus("Src", None);
    check("denied surface clears through the privacy path", denied.privacy_cleared);
    check("denied surface clears the frame", lock(&BADGE_FRAME).is_none());

    // 6. A badge drag lasts longer than the press window: while it runs,
    // our own window under the pointer reads back as a missing source
    // focus, and the field, its badge and the drag must survive.
    badge_drag_changed(true);
    let mut dragged = Reader::session(false);
    dragged.cards.token = None;
    dragged.badge_press_at = Some(Instant::now() - BADGE_PRESS_WINDOW - Duration::from_secs(3));
    dragged.take_missing_focus("Src", None);
    check(
        "a running drag keeps the field",
        dragged.field.as_ref().is_some_and(|field| field.token == 7),
    );
    check("a running drag keeps the badge frame", lock(&BADGE_FRAME).is_some());
    // 6b. Even a drag never keeps a field once another app is in front.
    let mut switched = Reader::session(false);
    switched.state.platform.front = Some(300);
    switched.take_missing_focus("Other", None);
    check("a running drag does not keep another app's field", switched.field.is_none());
    badge_drag_changed(false);
    // 6c. After the drag the usual press window applies: a later real loss clears.
    let mut after = Reader::session(false);
    after.cards.token = None;
    after.badge_press_at = Some(Instant::now() - BADGE_PRESS_WINDOW - Duration::from_millis(10));
    after.take_missing_focus("Src", None);
    check("after the drag a real missing focus clears", after.field.is_none());

    // 7. Activation first: the source's own activation closes the suggestions
    // before the confirmed press. The close arms the return on the new code;
    // the legacy shell has no such arm and keeps the old behaviour. The same
    // unchanged field is then read through the production take_field prefix.
    let mut activation_first = Reader::session(true);
    activation_first.close_compact(CompactHideReason::SourceClickedOrTyped);
    let same = activation_first.field.clone().expect("the field is retained");
    let (same_field, text_changed) = activation_first.take_field_decision(same);
    check("an activation return reads the same unchanged field", same_field && !text_changed);
    activation_first.source_pressed(Some(100), Instant::now());
    activation_first.take_missing_focus("Src", None);
    check(
        "after an activation return the same unchanged field survives the empty read",
        activation_first.field.as_ref().is_some_and(|field| field.token == 7),
    );
    let expires = activation_first.badge_return_recheck_at.expect("an empty return schedules a focus recheck");
    check("an empty source read can retain the field before expiry", activation_first.badge_return_deadline(expires - Duration::from_millis(1)).is_some());
    check("an expired return can no longer retain the field", activation_first.badge_return_deadline(expires).is_none());
    set_badge_focus_return(None);

    // 7b. Press first: the confirmed press closes the suggestions and arms the
    // return; the same unchanged field read follows, then the empty read.
    let mut press_first = Reader::session(true);
    press_first.source_pressed(Some(100), Instant::now());
    let same = press_first.field.clone().expect("the field is retained");
    let (same_field, text_changed) = press_first.take_field_decision(same);
    check("a press return reads the same unchanged field", same_field && !text_changed);
    press_first.take_missing_focus("Src", None);
    check(
        "after a press return the same unchanged field survives the empty read",
        press_first.field.as_ref().is_some_and(|field| field.token == 7),
    );
    set_badge_focus_return(None);

    // 7c. Changed text on the return ends it: the edit is seen even though the
    // watcher has no record yet (the retained field's text is compared), and
    // the following empty read clears.
    let mut edited = Reader::session(true);
    edited.source_pressed(Some(100), Instant::now());
    let mut changed = edited.field.clone().expect("the field is retained");
    changed.value.push_str(" Edited.");
    let (same_field, text_changed) = edited.take_field_decision(changed);
    check("an edited return reads the same field with changed text", same_field && text_changed);
    check("changed text ends the return", badge_focus_return_until().is_none());
    edited.take_missing_focus("Src", None);
    check("the empty read after an edit clears the field", edited.field.is_none());
    set_badge_focus_return(None);

    // 12. A queued press captured before the badge press that opened the
    // compact neither closes it nor arms a return; a later press closes it.
    let mut queued = Reader::session(true);
    let newer = Instant::now();
    queued.badge_press_at = Some(newer);
    set_badge_focus_return(None);
    queued.source_pressed(Some(100), newer - Duration::from_millis(40));
    check("a queued older press keeps the compact open", queued.compact_open);
    check("a queued older press arms no return", badge_focus_return_until().is_none());
    queued.source_pressed(Some(100), newer + Duration::from_millis(5));
    check("a real press after the badge closes the compact", !queued.compact_open);
    set_badge_focus_return(None);

    // 13. A native badge press that is validated (not yet opened) becomes the
    // pending press, so a source press captured before it cannot close the
    // compact it opened.
    windows::record(&[555]);
    let mut validated = Reader::session(true);
    validated.badge_press_at = None;
    let source_at = Instant::now() - Duration::from_millis(5);
    events::script_press(555);
    check("the native badge press validates", validated.badge_press_pending(Instant::now()));
    validated.source_pressed(Some(100), source_at);
    check("a queued older source press never closes the compact of a native badge press", validated.compact_open);
    let _ = events::take_local_press();
    let source_at = Instant::now() - Duration::from_millis(5);
    events::script_press(777);
    validated.source_pressed(Some(100), source_at);
    check("an unrecognized newer raw press is left for later validation", events::take_local_press().is_some());
    set_badge_focus_return(None);

    // 11. Draw reports are fenced: only the newest request, for the field
    // still in focus, can describe the overlay on screen.
    check("the newest draw report for the focused field is current", draw_report_current(3, 3, Some(7), 7));
    check("a stale draw report changes nothing", !draw_report_current(3, 2, Some(7), 7));
    check("a draw report for another field changes nothing", !draw_report_current(3, 3, Some(8), 7));
    check("a draw report without a focused field changes nothing", !draw_report_current(3, 3, None, 7));

${extraScenarios}
    println!("replay: all scenarios behaved as expected");
}
`;
}

function runReplay(extraScenarios: string, timeout = 180_000): void {
  const dir = mkdtempSync(join(tmpdir(), "gloss-badge-replay-"));
  try {
    const rs = join(dir, "replay.rs");
    const bin = join(dir, "replay");
    writeFileSync(rs, shellRuntime(extraScenarios));
    execFileSync("rustc", ["--edition", "2024", "-o", bin, rs], {
      encoding: "utf8",
      timeout: 120_000,
    });
    const output = execFileSync(bin, { encoding: "utf8", timeout: 30_000 });
    expect(output).toContain("replay: all scenarios behaved as expected");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

type ReplayEvent = {
  type: string;
  atMs: number;
  originPid?: number;
  frontPid?: number;
};

type DragReturnFixture = {
  sourcePid: number;
  fieldToken: number;
  badgeCount: number;
  pressWindowMs: number;
  events: ReplayEvent[];
};

type BadgeClickReturnFixture = {
  sourcePid: number;
  otherPid: number;
  fieldToken: number;
  badgeCount: number;
  linesDrawn: number;
  events: ReplayEvent[];
};

type SameWindowTargetChangeFixture = {
  sourcePid: number;
  fieldToken: number;
  badgeCount: number;
  events: ReplayEvent[];
};

type ReplayFixture = {
  dragReturn: DragReturnFixture;
  badgeClickReturn: BadgeClickReturnFixture;
  sameWindowTargetChange: SameWindowTargetChangeFixture;
};

const REPLAY_FIXTURE = JSON.parse(
  readFileSync(
    join(__dirname, "fixtures/desktop-badge-focus/replay-events.json"),
    "utf8",
  ),
) as ReplayFixture;

/// Renders the recorded drag-return order from the fixture. Values and order
/// come from the JSON; every statement calls a production method extracted
/// verbatim into the replay shell.
function dragReturnScenario(fixture: DragReturnFixture): string {
  const steps = fixture.events.map((event) => {
    switch (event.type) {
      case "badgeDragStarted":
        return `badge_drag_changed(true);
    let drag_started = Instant::now();
    let mut returned = Reader::session(false);
    returned.cards.token = None;
    returned.field = Some(TextField { token: ${fixture.fieldToken}, value: "She go to school.".to_owned(), editable: true });
    returned.field_pid = Some(${fixture.sourcePid});
    returned.observed = Some(${fixture.sourcePid});
    *lock(&BADGE_COUNT) = Some(${fixture.badgeCount});
    returned.badge_press_at = Some(drag_started);`;
      case "badgeDragEnded":
        return `badge_drag_changed(false);`;
      case "sourcePressed":
        return `returned.source_pressed(Some(${event.originPid}), drag_started + Duration::from_millis(${event.atMs}));`;
      case "focusNothing":
        return `returned.take_missing_focus("Src", None);`;
      default:
        throw new Error(`unknown drag event: ${event.type}`);
    }
  });
  return `
    ${steps.join("\n    ")}
    check(
        "the fixture press window matches production",
        BADGE_PRESS_WINDOW == Duration::from_millis(${fixture.pressWindowMs}),
    );
    check(
        "a completed drag keeps the same field",
        returned.field.as_ref().is_some_and(|field| field.token == ${fixture.fieldToken}),
    );
    check("a completed drag keeps the badge frame", lock(&BADGE_FRAME).is_some());
    check(
        "a completed drag keeps the badge count",
        *lock(&BADGE_COUNT) == Some(${fixture.badgeCount}),
    );
    check("a completed drag records no clear", returned.cleared.is_none());
`;
}

/// Renders the recorded badge-click return order from the fixture. The
/// production Lines state machine is driven only through fixture events.
function badgeClickReturnScenario(
  fixture: BadgeClickReturnFixture,
): string {
  const steps: string[] = [];
  for (const event of fixture.events) {
    switch (event.type) {
      case "badgePressPending":
        steps.push(`let click_started = Instant::now();
    let mut lines = Lines::default();
    lines.focused();
    lines.counted(true);
    lines.drawn(${fixture.linesDrawn}, click_started);
    let drawn_lines = lines.shown();
    let mut clicked = Reader::session(false);
    clicked.cards.token = Some(3);
    clicked.field = Some(TextField { token: ${fixture.fieldToken}, value: "She go to school.".to_owned(), editable: true });
    clicked.field_pid = Some(${fixture.sourcePid});
    clicked.observed = Some(${fixture.sourcePid});
    *lock(&BADGE_COUNT) = Some(${fixture.badgeCount});
    clicked.badge_press_at = Some(click_started);
    let pressed = clicked.validated_badge_press(click_started);`);
        break;
      case "badgeFocusNothing":
        steps.push(`clicked.take_missing_focus("Src", None);
    let badge_focus_kept = clicked.field.is_some();`);
        break;
      case "suggestionsOpened":
        steps.push(`clicked.compact_open = true;
    clicked.compact_source_pid = Some(${fixture.sourcePid});
    BADGE_RETURN_ARMED.store(true, std::sync::atomic::Ordering::SeqCst);`);
        break;
      case "sourcePressed":
        steps.push(`clicked.source_pressed(Some(${event.originPid}), click_started + Duration::from_millis(${event.atMs}));`);
        break;
      case "caretFocusNothing":
        steps.push(`clicked.take_missing_focus("Src", None);
    if clicked.cleared.is_some() { lines.cleared(); }
    let kept_frame = lock(&BADGE_FRAME).is_some();
    let kept_count = *lock(&BADGE_COUNT);
    let kept_lines = lines.shown() && lines.has_marks();`);
        break;
      case "suggestionsClosed":
        steps.push(`let closed = !clicked.compact_open;
    let closed_lines = lines.has_marks() && lines.shown();`);
        break;
      case "caretReturned":
        steps.push(`let caret_actions = lines.back();
    let caret_marks = lines.has_marks();`);
        break;
      case "fieldChanged":
        steps.push(`let field_actions = lines.focused();`);
        break;
      case "appSwitched":
        steps.push(`let mut away = Reader::session(false);
    away.state.platform.front = Some(${event.frontPid ?? fixture.otherPid});
    away.take_missing_focus("Other", None);`);
        steps.push(`if away.cleared.is_some() { lines.cleared(); }`);
        break;
      default:
        throw new Error(`unknown badge-click event: ${event.type}`);
    }
  }
  return `
    ${steps.join("\n    ")}
    check("underlines are drawn before the badge click", drawn_lines);
    check("the badge press preserves the suggestion session", pressed);
    check("the first badge focus read keeps the field", badge_focus_kept);
    check("the caret return keeps the same field", clicked.field.as_ref().is_some_and(|field| field.token == ${fixture.fieldToken}));
    check("the badge press keeps the badge frame", kept_frame);
    check(
        "the badge press keeps the badge count",
        kept_count == Some(${fixture.badgeCount}),
    );
    check("the badge press keeps the underlines", kept_lines);
    check("closing the suggestions closes the compact", closed);
    check("closing the suggestions keeps the underlines", closed_lines);
    check(
        "returning to the same field remeasures the underlines",
        caret_actions == vec![LineAction::Measure],
    );
    check("returning to the same field keeps the marks", caret_marks);
    check(
        "a real field change hides the underlines",
        field_actions == vec![LineAction::Hide] && !lines.has_marks(),
    );
    check("another app clears the field", away.field.is_none());
    check("another app clears the badge frame", lock(&BADGE_FRAME).is_none());
    check("another app clears the badge count", lock(&BADGE_COUNT).is_none());
`;
}

/// The same source window remains frontmost after a drag, but AX reports a
/// different text field whose bounded fallback is refused. The production
/// reader must classify that as an unreadable target so the saved Reader
/// clears the old badge and count; the legacy reader maps it to Nothing and
/// wrongly preserves them.
function sameWindowTargetChangeScenario(
  fixture: SameWindowTargetChangeFixture,
): string {
  const steps = fixture.events.map((event) => {
    switch (event.type) {
      case "badgeDragStarted":
        return `badge_drag_changed(true);`;
      case "badgeDragEnded":
        return `badge_drag_changed(false);`;
      case "sourcePressed":
        return `changed.source_pressed(Some(${event.originPid}), target_started + Duration::from_millis(${event.atMs}));`;
      case "textFieldFallbackRefused":
        return `let focus = read_selected_focus(
        Some("different-field"),
        |_: &&str| false,
        |_: &&str| false,
        Focus::Nothing,
        || Focus::Unreadable { frame: None, text_role: false },
        |_: &&str| NodeMeta { role: "AXTextField".to_owned(), secure: false, root_self: true },
        |_: &str| Focus::Unreadable { frame: None, text_role: true },
        |_: &str| None::<&str>,
        |focus| matches!(focus, Focus::Unreadable { .. }),
    );
    let unreadable = match focus {
        Focus::Nothing => None,
        Focus::Unreadable { frame, text_role } => Some((frame, text_role)),
    };
    check(&format!("the AX reader identifies a focused unreadable target: {focus:?}"), unreadable.is_some());
    check(
        "the confirmed source click arms only the transient return window",
        badge_focus_return_until().is_some(),
    );
    changed.take_missing_focus("Src", unreadable);`;
      default:
        throw new Error(`unknown same-window target event: ${event.type}`);
    }
  });
  return `
    let target_started = Instant::now();
    let absent = read_selected_focus(
        None::<&str>,
        |_: &&str| false,
        |_: &&str| false,
        Focus::Nothing,
        || Focus::Unreadable { frame: None, text_role: false },
        |_: &&str| NodeMeta { role: "AXButton".to_owned(), secure: false, root_self: false },
        |_: &str| Focus::Nothing,
        |_: &str| None::<&str>,
        |focus| matches!(focus, Focus::Unreadable { .. }),
    );
    check("an absent AX target stays distinct from a known target", matches!(absent, Focus::Nothing));
    let mut changed = Reader::session(false);
    changed.cards.token = None;
    changed.field = Some(TextField { token: ${fixture.fieldToken}, value: "She go to school.".to_owned(), editable: true });
    changed.field_pid = Some(${fixture.sourcePid});
    changed.observed = Some(${fixture.sourcePid});
    *lock(&BADGE_COUNT) = Some(${fixture.badgeCount});
    ${steps.join("\n    ")}
    check("the source app remains frontmost during the field switch", changed.state.platform.front == Some(${fixture.sourcePid}));
    check("a refused same-window field target clears the saved field", changed.field.is_none());
    check("a refused same-window field target clears the badge frame", lock(&BADGE_FRAME).is_none());
    check("a refused same-window field target clears the old badge count", lock(&BADGE_COUNT).is_none());
    check("a refused same-window field target records focus loss", changed.cleared == Some("focus-lost"));
`;
}

/// Recorded sequence: a badge drag lasts 2-3 s, longer than the production
/// press window. The drag ends, then a click back into the same text posts a
/// confirmed source press (which ends the press protection) and a transient
/// empty focus read while the caret returns. No text changed, so the visible
/// badge and its count must survive. Red on the current HEAD: the missing
/// focus read clears the field, frame and count.
it.skipIf(!HAS_RUSTC)(
  "keeps the badge and count when a completed drag returns the caret to the same field",
  () => {
    runReplay(dragReturnScenario(REPLAY_FIXTURE.dragReturn));
  },
  180_000,
);

/// Recorded sequence: badge click opens the suggestions, a source click closes
/// them, then a transient empty focus arrives as the caret returns. Underlines
/// survive that read, while a real field or app change still hides them.
it.skipIf(!HAS_RUSTC)(
  "keeps underlines through badge-click suggestions and clears on a real switch",
  () => {
    runReplay(badgeClickReturnScenario(REPLAY_FIXTURE.badgeClickReturn));
  },
  180_000,
);

it.skipIf(!HAS_RUSTC)(
  "clears the old badge when a same-window text-field fallback is refused",
  () => {
    runReplay(sameWindowTargetChangeScenario(REPLAY_FIXTURE.sameWindowTargetChange));
  },
  180_000,
);

it.skipIf(!HAS_RUSTC)("replays the badge-click focus order against verbatim production methods", () => {
  const dir = mkdtempSync(join(tmpdir(), "gloss-badge-replay-"));
  try {
    const rs = join(dir, "replay.rs");
    const bin = join(dir, "replay");
    writeFileSync(rs, shellRuntime());
    execFileSync("rustc", ["--edition", "2024", "-o", bin, rs], {
      encoding: "utf8",
      timeout: 120_000,
    });
    const output = execFileSync(bin, { encoding: "utf8", timeout: 30_000 });
    expect(output).toContain("replay: all scenarios behaved as expected");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 180_000);
