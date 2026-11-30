import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Source-wiring checks for the daily-words menu and island refresh: they fail
// before the native implementation exists and pass after it, without running
// any app code.

function readSource(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

describe("daily words menu section", () => {
  it("tops the menu with a disabled words section using native check items", () => {
    const tray = readSource("../desktop/src-tauri/src/tray.rs");
    expect(tray).toContain("Words of the day");
    expect(tray).toContain("words-today");
    expect(tray).toMatch(/word-today-\{index\}/);
    // The used mark is the system check column: disabled item, checked state.
    expect(tray).toContain("CheckMenuItem::with_id");
    expect(tray).toMatch(/\*used/);
    const words = readSource("../desktop/src-tauri/src/daily_words.rs");
    // No text prefix, so all three rows keep the same left edge.
    expect(words).not.toContain("✓");
    expect(words).toContain("checked: word.used_today");
    // The refresh decision is shared with tests and keeps identical content out.
    expect(tray).toContain("publish_menu_if_changed");
    expect(tray).toContain("run_on_main_thread");
  });
});

describe("recording hint wiring", () => {
  it("injects the words into the island snapshot without reopening it", () => {
    const island = readSource("../desktop/src-tauri/src/island.rs");
    expect(island).toContain("today_words");
    expect(island).toContain("refresh_visible_snapshot");
    expect(island).toContain("refresh_words");
  });
});

describe("daily words refresh wiring", () => {
  it("reads the typed day and words response and refreshes on events", () => {
    const api = readSource("../desktop/src-tauri/src/api.rs");
    expect(api).toContain("words_today");
    expect(api).toContain("used_today");
    const words = readSource("../desktop/src-tauri/src/daily_words.rs");
    expect(words).toContain("request_refresh");
    expect(words).toContain("start_day_timer");
    const state = readSource("../desktop/src-tauri/src/state.rs");
    expect(state).toContain("request_refresh");
    const dictation = readSource("../desktop/src-tauri/src/dictation.rs");
    expect(dictation).toContain("request_refresh");
    const writing = readSource("../desktop/src-tauri/src/writing.rs");
    expect(writing).toContain("crate::daily_words::request_refresh(&app)");
    // Only a recorded independent use for today asks for a refresh.
    expect(writing).toContain("counted_independent_use_on");
    expect(writing).toContain("deliver_and_refresh");
  });

  it("hides words without a ready engine or account and invalidates late fetches", () => {
    const source = readSource("../desktop/src-tauri/src/daily_words.rs");
    const snapshot = source.slice(source.indexOf("fn snapshot_with<"), source.indexOf("pub fn inject_today_words"));
    expect(snapshot.indexOf("env.availability()")).toBeLessThan(snapshot.indexOf("env.session()"));
    expect(snapshot).toContain("return Vec::new()");
    expect(source.slice(source.indexOf("fn snapshot_for("), source.indexOf("pub fn inject_today_words"))).toContain("snapshot_with");
    expect(readSource("../desktop/src-tauri/src/state.rs")).toContain("clear_if_unavailable");
  });
});
