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

// Red/green replay for the denied native draw: the old native draw never
// reports back, so the Reader keeps overlay_shown=true while the window is
// off screen. The production show_overlay / overlay_drawn pair is extracted
// verbatim from runtime.rs into a tiny Reader shell (native/state stubs
// only) and compiled with rustc. Red on the baseline (the refused draw is
// never reconciled), green with the draw-report event.
const RUNTIME_RS = join(
  __dirname,
  "../desktop/src-tauri/src/auto_check/runtime.rs",
);

const LINES_RS = join(
  __dirname,
  "../desktop/src-tauri/src/auto_check/lines.rs",
);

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

/// A method that may be missing from a legacy source: the verbatim body when
/// present, otherwise the documented legacy stand-in.
function extractOptionalMethod(source: string, name: string, legacy: string): string {
  return source.includes(`    fn ${name}(`) ? extractMethod(source, name) : legacy;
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

// Legacy stand-in: the old reader never answered a draw, so draining the
// report channel changes nothing. The behaviour assertions below then fail
// with the semantic message, not a missing-API error.
const LEGACY_OVERLAY_DRAWN = `    fn overlay_drawn(&mut self, _token: u64, _revision: u64, _shown: bool, _now: Instant) {}`;

function shellRuntime(): string {
  const source = readFileSync(RUNTIME_RS, "utf8");
  const showOverlay = extractMethod(source, "show_overlay");
  const overlayDrawn = extractOptionalMethod(source, "overlay_drawn", LEGACY_OVERLAY_DRAWN);
  const drawFence = extractDrawFence(source);
  // The new show_overlay reports the native answer back through the channel
  // (`let shown`); the old one just fires the draw and never reports.
  const reportsDraw = showOverlay.includes("let shown");
  const showMetadataArg = showOverlay.includes("overlay_check_show") ? ", _show: ()" : "";
  const reportNote = reportsDraw
    ? "production show_overlay reports the native answer (let shown)"
    : "legacy show_overlay never reports the native answer";
  return `// Generated replay shell: the production draw methods below are
// extracted verbatim from auto_check/runtime.rs, and the underlines state
// machine from auto_check/lines.rs, at test time. Every other item in this
// file is a stub (native overlay gate, channel, scripted geometry).
// ${reportNote}.
use std::sync::mpsc::{Receiver, Sender};
use std::time::{Duration, Instant};

${drawFence}

${extractLines()}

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

#[derive(Debug)]
enum Event {
    OverlayDrawn { token: u64, revision: u64, shown: bool },
}

mod overlay {
    use super::Rect;
    use std::sync::atomic::{AtomicBool, Ordering};

    pub struct Highlight;
    pub struct Line;

    static ALLOWED: AtomicBool = AtomicBool::new(true);
    static VISIBLE: AtomicBool = AtomicBool::new(false);

    pub fn set_allowed(allowed: bool) {
        ALLOWED.store(allowed, Ordering::SeqCst);
    }

    pub fn visible() -> bool {
        VISIBLE.load(Ordering::SeqCst)
    }

    /// Native STUB: the denied gate hides the window instead of drawing and
    /// reports it back, like the production privacy gate.
    pub fn show_with_context(frame: Rect, highlights: &[Highlight], lines: &[Line], _context: ()${showMetadataArg}) -> bool {
        show_with_highlights(frame, highlights, lines)
    }

    pub fn show_with_highlights(_frame: Rect, _highlights: &[Highlight], _lines: &[Line]) -> bool {
        if !ALLOWED.load(Ordering::SeqCst) {
            VISIBLE.store(false, Ordering::SeqCst);
            return false;
        }
        VISIBLE.store(true, Ordering::SeqCst);
        true
    }
}

struct Reader {
    hide_context: (),
    field: Option<TextField>,
    overlay_shown: bool,
    overlay_revision: u64,
    overlay_check_show: Option<()>,
    frame_key: Option<()>,
    lines: Lines,
    sender: Sender<Event>,
    receiver: Receiver<Event>,
}

impl Reader {
    fn session() -> Self {
        let (sender, receiver) = std::sync::mpsc::channel();
        let mut lines = Lines::default();
        lines.focused();
        lines.counted(true);
        Self {
            hide_context: (),
            field: Some(TextField { token: 7 }),
            overlay_shown: false,
            overlay_revision: 0,
            overlay_check_show: None,
            frame_key: None,
            lines,
            sender,
            receiver,
        }
    }

    fn run_on_main<R>(&self, job: impl FnOnce() -> R) -> R {
        job()
    }

    fn window_show(&self, _trigger: &'static str) {}

    /// Routes only the production Measure action to the scripted native
    /// geometry: the fixture has one line, then the production show path
    /// draws it. No real GUI or AX.
    fn apply(&mut self, actions: Vec<LineAction>, _reason: &str) {
        for action in actions {
            if action == LineAction::Measure {
                let now = Instant::now();
                self.frame_key = Some(());
                self.show_overlay(Rect { x: 0.0, y: 0.0, width: 100.0, height: 20.0 }, Vec::new(), vec![overlay::Line]);
                self.lines.drawn(1, now);
            }
        }
    }

    fn drain(&mut self, now: Instant) {
        while let Ok(event) = self.receiver.try_recv() {
            match event {
                Event::OverlayDrawn { token, revision, shown } => self.overlay_drawn(token, revision, shown, now),
            }
        }
    }

${showOverlay}

${overlayDrawn}
}

fn check(label: &str, held: bool) {
    assert!(held, "native refusal must reconcile reader visibility: {label}");
    println!("replay ok: {label}");
}

fn main() {
    // 1. The native gate denies the draw (lock, secure prompt): the reader
    // must stop believing the lines are shown and forget the measured frame,
    // so the next safety check measures again.
    overlay::set_allowed(false);
    let mut denied = Reader::session();
    denied.apply(vec![LineAction::Measure], "measure");
    let now = Instant::now();
    denied.drain(now);
    check("a denied native draw leaves the native window off screen", !overlay::visible());
    check("a denied native draw clears the reader flag", !denied.overlay_shown);
    check("a denied native draw clears the lines flag", !denied.lines.shown());
    // The retry is a short timer, not a spin: one frame later the draw is
    // asked again (literal 16ms; the baseline has no DRAW_RETRY constant).
    let at = now + Duration::from_millis(16);
    check("a denied native draw retries one frame later", denied.lines.next_deadline() == Some(at));
    let actions = denied.lines.tick(at);
    denied.apply(actions, "draw-retry");
    denied.drain(at);
    check("a second denial waits for the safety check", denied.lines.next_deadline() == Some(at + SAFETY_TICK));

    // 2. The gate allows again: one frame later the draw is asked, measured
    // and shown, with no typing in between.
    overlay::set_allowed(true);
    let mut allowed = Reader::session();
    allowed.apply(vec![LineAction::Measure], "measure");
    allowed.drain(Instant::now());
    let due: Vec<LineAction> = allowed.lines.tick(Instant::now() + Duration::from_millis(16));
    allowed.apply(due, "draw-retry");
    allowed.drain(Instant::now());
    check("an allowed draw is on screen", overlay::visible());
    check("an allowed draw restores the reader flag", allowed.overlay_shown);
    check("an allowed draw restores the lines flag", allowed.lines.shown());

    // 3. A stale answer changes nothing: an older revision, or a field that
    // is no longer the one drawn, is ignored.
    overlay::set_allowed(true);
    let mut stale = Reader::session();
    stale.apply(vec![LineAction::Measure], "measure");
    stale.drain(Instant::now());
    let first = stale.overlay_revision;
    stale.apply(vec![LineAction::Measure], "measure");
    stale.drain(Instant::now());
    stale.overlay_drawn(7, first, false, Instant::now());
    check("a stale revision refusal is ignored", stale.overlay_shown && stale.lines.shown());
    stale.field = Some(TextField { token: 99 });
    let current = stale.overlay_revision;
    stale.overlay_drawn(7, current, false, Instant::now());
    check("a foreign-field refusal is ignored", stale.overlay_shown && stale.lines.shown());
}
`;
}

it.runIf(HAS_RUSTC)("denied native draw reconciles reader visibility", () => {
  const dir = mkdtempSync(join(tmpdir(), "gloss-wave80-F-draw-"));
  try {
    const source = shellRuntime();
    const replay = join(dir, "replay.rs");
    const binary = join(dir, "replay");
    writeFileSync(replay, source);
    execFileSync("rustc", ["--edition", "2021", "-O", replay, "-o", binary], {
      stdio: "pipe",
      timeout: 120_000,
    });
    const output = execFileSync(binary, { encoding: "utf8", timeout: 60_000 });
    expect(output).toContain("a denied native draw clears the reader flag");
    expect(output).toContain("an allowed draw restores the reader flag");
    expect(output).toContain("a stale revision refusal is ignored");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
