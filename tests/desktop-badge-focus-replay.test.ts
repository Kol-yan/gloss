import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

function rustcPresent(): boolean {
  try {
    execFileSync("rustc", ["--version"], { stdio: "pipe", timeout: 10_000 });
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

const EXTRACTED_METHODS = [
  "badge_press_pending",
  "validated_badge_press",
  "preserve_missing_focus",
  "take_missing_focus",
] as const;

it("captures real source input before the compact has opened", () => {
  const source = readFileSync(RUNTIME_RS, "utf8");
  const from = source.indexOf("pub fn start(");
  expect(from).toBeGreaterThanOrEqual(0);
  const start = source.slice(from, source.indexOf("\n}\n", from));
  // A source click must cancel our pending press even in a badge-only session.
  expect(start.match(/if lock\(&LAST_FIELD\)\.is_none\(\) \{ return; \}/gu)).toHaveLength(2);
  expect(start).not.toContain("if !compact_is_open()");
  expect(start.match(/Event::SourcePressed \{ pid, at \}/gu)).toHaveLength(2);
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

function extractConst(source: string): string {
  const match = source.match(/const BADGE_PRESS_WINDOW: Duration = ([^;]+);/);
  if (!match) {
    throw new Error("BADGE_PRESS_WINDOW const not found");
  }
  return `const BADGE_PRESS_WINDOW: Duration = ${match[1]};`;
}

/// Extracts the badge drag flag verbatim: its static and the two free
/// functions that set and read it.
function extractDragFlag(source: string): string {
  const flag = source.match(/static BADGE_DRAGGING: [^\n]+;/);
  if (!flag) {
    throw new Error("BADGE_DRAGGING static not found");
  }
  const free = (marker: string) => {
    const start = source.indexOf(marker);
    const close = source.indexOf("\n}", start);
    if (start < 0 || close < 0) {
      throw new Error(`production function not found: ${marker}`);
    }
    return source.slice(start, close + "\n}".length);
  };
  return [flag[0], free("pub fn badge_drag_changed("), free("fn badge_dragging(")].join("\n\n");
}

function shellRuntime(): string {
  const source = readFileSync(RUNTIME_RS, "utf8");
  const methods = EXTRACTED_METHODS.map((name) =>
    extractMethod(source, name),
  ).join("\n\n");
  const window = extractConst(source);
  const dragFlag = extractDragFlag(source);
  return `// Generated replay shell: the four production decision methods below
// are extracted verbatim from auto_check/runtime.rs at test time. Every
// other item in this file is a stub (simplified fields, dummy lock,
// scripted platform and scripted native press/window records); no policy
// is reimplemented here. The badge and card windows are focusable:false
// (the panel takes focus instead), so a suggestion-surface press is only
// ever identified by its recorded native window number.
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

${window}

${dragFlag}

#[derive(Clone, Copy, PartialEq, Debug)]
struct Rect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[derive(Clone, Debug)]
struct TextField {
    token: u64,
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Level {
    C,
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum CompactHideReason {
    FocusLost,
    Privacy,
}

impl CompactHideReason {
    fn as_str(&self) -> &'static str {
        match self {
            CompactHideReason::FocusLost => "focus-lost",
            CompactHideReason::Privacy => "privacy",
        }
    }
}

static BADGE_FRAME: Mutex<Option<(f64, f64, f64, f64)>> = Mutex::new(None);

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

struct Reader {
    field: Option<TextField>,
    compact_open: bool,
    hover: HoverShell,
    cards: CardShell,
    badge_press_at: Option<Instant>,
    field_pid: Option<i32>,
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
        Self {
            field: Some(TextField { token: 7 }),
            compact_open,
            hover: HoverShell { token: None },
            cards: CardShell { token: Some(3) },
            badge_press_at: None,
            field_pid: Some(100),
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

    fn fresh_writing_allowed(&self, _app_name: &str) -> bool {
        self.state.allowed
    }

    fn security_clear(&mut self) {
        self.privacy_cleared = true;
        self.field = None;
        self.compact_open = false;
        lock(&BADGE_FRAME).take();
        self.badge_press_at = None;
    }

    fn clear_current_field(&mut self, reason: CompactHideReason) {
        self.cleared = Some(reason.as_str());
        self.field = None;
        self.compact_open = false;
        lock(&BADGE_FRAME).take();
        self.badge_press_at = None;
    }

    fn level(&self) -> Option<Level> {
        Some(Level::C)
    }

    fn show_unavailable(&mut self, _frame: Option<Rect>) {
        self.unavailable_shown = true;
    }

${methods}
}

fn check(label: &str, held: bool) {
    assert!(held, "replay scenario failed: {label}");
    println!("replay ok: {label}");
}

fn main() {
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

    println!("replay: all scenarios behaved as expected");
}
`;
}

it.skipIf(!HAS_RUSTC)("replays the badge-click focus order against verbatim production methods", () => {
  const dir = mkdtempSync(join(tmpdir(), "gloss-badge-replay-"));
  try {
    const rs = join(dir, "replay.rs");
    const bin = join(dir, "replay");
    writeFileSync(rs, shellRuntime());
    execFileSync("rustc", ["--edition", "2021", "-o", bin, rs], {
      encoding: "utf8",
      timeout: 120_000,
    });
    const output = execFileSync(bin, { encoding: "utf8", timeout: 30_000 });
    expect(output).toContain("replay: all scenarios behaved as expected");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 180_000);
