import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

const RUST = resolve("desktop/src-tauri/src/auto_check");

function hasRustc(): boolean {
  try {
    execFileSync("rustc", ["--version"], { stdio: "pipe", timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

function method(source: string, name: string): string {
  const start = source.indexOf(`    fn ${name}(`);
  const end = source.indexOf("\n    }", start);
  if (start < 0 || end < 0) throw new Error(`Reader method unavailable: ${name}`);
  return source.slice(start, end + "\n    }".length);
}

function replaySource(): string {
  const source = readFileSync(join(RUST, "runtime.rs"), "utf8");
  const at = source.includes("    fn pointer_moved_at(");
  // Run the same trace on the old Reader by substituting the scripted clock
  // at the single version-specific entry point.
  const sample = at ? method(source, "pointer_moved_at") :
    method(source, "pointer_moved").replace("Instant::now()", "self.clock");
  const sampleCall = at ? "self.pointer_moved_at(x, y, now);" : "self.pointer_moved(x, y);";
  const poll = at ? method(source, "poll_hover") : `
            fn poll_hover(&mut self, now: Instant) {
                if let Some(effect) = self.hover.poll(now) {
                    self.apply_hover(&[effect]);
                }
            }`;
  return `#![allow(dead_code)]
mod auto_check {
    #[path = ${JSON.stringify(join(RUST, "hover.rs"))}]
    mod hover;
    #[path = ${JSON.stringify(join(RUST, "underlines.rs"))}]
    mod underlines;
    #[path = ${JSON.stringify(join(RUST, "place.rs"))}]
    mod place;

    mod replay {
        use std::time::{Duration, Instant};
        use super::hover::{Effect, Hover};
        use super::underlines::{self, Fix, Layout, Rect};
        type HoverEffect = Effect;

        fn badge_dragging() -> bool { false }

        struct Reader {
            hover: Hover,
            hover_word: Option<Rect>,
            hover_exit_point: Option<(f64, f64)>,
            layout: Layout,
            suggestions: Vec<()>,
            frame: Rect,
            clock: Instant,
            visible: Option<u64>,
            shows: usize,
        }
        impl Reader {
${sample}
${poll}
            fn visible_card_frame(&self, _: Rect) -> Option<Rect> { Some(self.frame) }

            fn apply_hover(&mut self, effects: &[Effect]) {
                for effect in effects {
                    match *effect {
                        Effect::OpenCard(token) => {
                            self.shows += 1;
                            self.visible = Some(token);
                        }
                        Effect::CloseCard => self.visible = None,
                        _ => {}
                    }
                }
            }

            fn move_at(&mut self, start: Instant, ms: u64, x: f64, y: f64) {
                let now = start + Duration::from_millis(ms);
                self.clock = now;
                ${sampleCall}
                self.poll_hover(now);
            }
        }

        pub fn run(trace: &str) {
            let start = Instant::now();
            let screen = Rect { x: 0.0, y: 0.0, width: 1440.0, height: 900.0 };
            let word = Rect { x: 120.0, y: 200.0, width: 36.0, height: 18.0 };
            let other = if trace == "next" {
                Rect { x: 490.0, y: 299.0, width: 120.0, height: 18.0 }
            } else {
                Rect { x: 145.0, y: 213.0, width: 120.0, height: 18.0 }
            };
            let fixes = [Fix::new(0, 2).unwrap(), Fix::new(4, 6).unwrap()];
            let layout = underlines::layout(&fixes, 8, Some(screen), |fix| {
                match fix.start {
                    0 => vec![word],
                    _ if trace != "gap" => vec![other],
                    _ => Vec::new(),
                }
            });
            let mut reader = Reader {
                hover: Hover::default(), hover_word: None, hover_exit_point: None, layout,
                suggestions: vec![(), ()], frame: super::place::card_frame(word, (320.0, 146.0), screen),
                clock: start, visible: None, shows: 0,
            };
            // Start on the painted line in both revisions.
            reader.move_at(start, 0, 136.0, 217.0);
            reader.poll_hover(start + Duration::from_millis(300));
            assert_eq!(reader.visible, Some(0));
            if trace == "gap" {
                reader.move_at(start, 340, 180.0, 220.0);
                reader.poll_hover(start + Duration::from_millis(550));
                assert_eq!(reader.visible, Some(0), "card closed while pausing inside the gap");
            } else if trace == "neighbor" {
                reader.move_at(start, 340, 185.0, 229.0);
                assert_eq!(reader.visible, Some(0), "another underline replaced the open card");
            }
            reader.move_at(start, 620, 285.0, 240.0);
            reader.move_at(start, 880, 340.0, 312.0);
            assert_eq!(reader.shows, 1, "pointer travel should present the same card once");
            reader.move_at(start, 910, 505.0, 315.0);
            reader.poll_hover(start + Duration::from_millis(1109));
            assert_eq!(reader.visible, Some(0));
            reader.poll_hover(start + Duration::from_millis(1110));
            assert_eq!(reader.visible, None, "outside grace elapsed");
            if trace == "next" {
                reader.poll_hover(start + Duration::from_millis(1410));
                assert_eq!(reader.visible, Some(1), "pointer resting on the next word should open it");
            }
        }
    }

    pub fn run(trace: &str) { replay::run(trace); }
}

fn main() { auto_check::run(&std::env::args().nth(1).unwrap()); }
`;
}

it.skipIf(!hasRustc())("holds the same hover card through recorded gap and neighbor motion", () => {
  const dir = mkdtempSync(join(tmpdir(), "gloss-hover-replay-"));
  try {
    const source = join(dir, "replay.rs");
    const binary = join(dir, process.platform === "win32" ? "replay.exe" : "replay");
    writeFileSync(source, replaySource());
    execFileSync("rustc", ["--edition=2024", source, "-o", binary], { timeout: 30_000 });
    const failures = ["gap", "neighbor", "next"].flatMap((trace) => {
      try {
        execFileSync(binary, [trace], { timeout: 5_000, stdio: "pipe" });
        return [];
      } catch (error) {
        return [`${trace}: ${String(error)}`];
      }
    });
    expect(failures).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 40_000);
