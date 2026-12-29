import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, beforeAll, afterAll } from "vitest";

const FIXTURES = "tests/fixtures/tray-headless";
const TRAY_SOURCE = "desktop/src-tauri/src/tray.rs";

function productionSource(): string {
  const source = readFileSync(TRAY_SOURCE, "utf8");
  const marker = source.search(/\n#\[cfg\(test\)\]\s*\nmod tests\s*\{/);
  if (marker < 0) {
    throw new Error("tray.rs has no strippable unit test module");
  }
  // The harness compiles the real module standalone: the only edit is
  // stubbing the icon bytes, which never affect menu logic.
  return source
    .slice(0, marker)
    .replace('include_bytes!("../icons/tray.png")', "&[0u8; 1]")
    .replace('include_bytes!("../icons/tray-active.png")', "&[0u8; 1]")
    .replace('include_bytes!("../icons/tray-problem.png")', "&[0u8; 2]")
    .replace('include_bytes!("../icons/tray-active-problem.png")', "&[0u8; 2]");
}

function facts(binary: string, scenario: string): Record<string, string> {
  const out = execFileSync(binary, [scenario], { encoding: "utf8", timeout: 60_000 });
  const result: Record<string, string> = {};
  for (const line of out.split("\n")) {
    const match = line.match(/^([a-z_]+)=(.*)$/);
    if (match) {
      result[match[1]] = match[2];
    }
  }
  return result;
}

function buildHarness(dir: string): string {
  const copy = (fixture: string, name: string) => copyFileSync(join(FIXTURES, fixture), join(dir, name));
  copy("fake_log.rs", "fake_log.rs");
  copy("fake_opener.rs", "fake_opener.rs");
  copy("fake_tauri.rs", "fake_tauri.rs");
  copy("app_settings.rs", "settings.rs");
  copy("app_state.rs", "state.rs");
  copy("app_engine.rs", "engine.rs");
  copy("app_check.rs", "check.rs");
  copy("app_links.rs", "app_links.rs");
  copy("app_dictation.rs", "dictation.rs");
  copy("app_shortcuts.rs", "shortcuts.rs");
  copy("app_windows.rs", "windows.rs");
  copy("app_daily_words.rs", "daily_words.rs");
  copy("app_auto_check.rs", "auto_check.rs");
  copy("harness_main.rs", "main.rs");
  writeFileSync(join(dir, "tray_prod.rs"), productionSource());
  const rustc = (args: string[]) => execFileSync("rustc", args, { cwd: dir, stdio: "pipe", timeout: 120_000 });
  const edition = "2024";
  rustc(["--edition=" + edition, "--crate-type=rlib", "--crate-name=log", "fake_log.rs", "-o", "liblog.rlib"]);
  rustc(["--edition=" + edition, "--crate-type=rlib", "--crate-name=tauri_plugin_opener", "fake_opener.rs", "-o", "libtauri_plugin_opener.rlib"]);
  rustc(["--edition=" + edition, "--crate-type=rlib", "--crate-name=tauri", "fake_tauri.rs", "--extern", "log=liblog.rlib", "--extern", "tauri_plugin_opener=libtauri_plugin_opener.rlib", "-L", ".", "-o", "libtauri.rlib"]);
  rustc(["--edition=" + edition, "main.rs", "--extern", "tauri=libtauri.rlib", "--extern", "tauri_plugin_opener=libtauri_plugin_opener.rlib", "--extern", "log=liblog.rlib", "-L", ".", "-o", "tray_harness"]);
  return join(dir, "tray_harness");
}

describe("tray menu stays attached through dictation refreshes", () => {
  let dir = "";
  let binary = "";
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "gloss-tray-headless-"));
    try {
      binary = buildHarness(dir);
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  }, 180_000);
  afterAll(() => {
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("attaches a full root menu before the tray icon exists", { timeout: 180_000 }, () => {
    const initial = facts(binary, "initial");
    expect(initial["builder_menu"]).toBe("1");
    expect(initial["builder_rows"]).toBe("21");
    expect(initial["set_menu_calls"]).toBe("0");
    expect(initial["backing_rows"]).toBe("21");
    expect(initial["builder_matches_root"]).toBe("1");
  });

  it("says it is starting until the server answers", { timeout: 180_000 }, () => {
    const start = facts(binary, "starting");
    expect(start["while_starting"]).toContain("Starting\u2026");
    expect(start["while_starting"]).not.toContain("Not signed in");
    expect(start["when_ready"]).toContain("Signed in");
    expect(start["when_ready"]).not.toContain("Starting");
  });

  it("updates the existing menu for secure input and restores the usual status", () => {
    const menu = facts(binary, "secure_input");
    const message = "Checking is paused: another app is protecting password entry";
    expect(menu["paused"]?.split(message)).toHaveLength(2);
    expect(menu["released"]).not.toContain(message);
    expect(menu["released"]).toContain("Signed in");
    expect(menu["root_same"]).toBe("1");
  });

  it("offers a new version, Settings and Help together, above Quit", { timeout: 180_000 }, () => {
    const menu = facts(binary, "new_version");
    expect(menu["without"]).toMatch(/My words\|---\|Settings\u2026\|Help>gloss Help,Report a problem\u2026\|---\|Quit gloss$/);
    expect(menu["without"]).not.toContain("Update to");
    expect(menu["with"]).toMatch(/My words\|---\|Update to 0\.1\.0-alpha\.2\|Settings\u2026\|Help>/);
    expect(menu["root_same"]).toBe("1");
    expect(menu["opened"]).toBe("Update,Help,ReportProblem");
  });

  it("leads to the access steps while macOS keeps gloss out of the app in front", { timeout: 180_000 }, () => {
    const blocked = facts(binary, "blocked_app");
    expect(blocked["while_blocked"]).toContain("Allow gloss in Notes\u2026");
    expect(blocked["while_blocked"]).not.toContain("Turn off gloss");
    expect(blocked["while_blocked"]).not.toContain("Signed in");
    expect(blocked["while_blocked"]).toContain("Settings");
    expect(blocked["when_allowed"]).not.toContain("Allow gloss");
    expect(blocked["when_allowed"]).toContain("Turn off gloss");
  });

  it("invalidates the model cache right after a tray toggle-off save, before settings_changed", { timeout: 180_000 }, () => {
    const toggled = facts(binary, "toggle_off_invalidate");
    expect(toggled["events"]).toBe("save|invalidate_model_cache|settings_changed");
  });

  it("invalidates the model cache right after a tray snooze save, before settings_changed", { timeout: 180_000 }, () => {
    const snoozed = facts(binary, "snooze_invalidate");
    expect(snoozed["events"]).toBe("save|invalidate_model_cache|settings_changed");
  });

  it("does not invalidate the model cache when a tray toggle-off save fails", { timeout: 180_000 }, () => {
    const failed = facts(binary, "toggle_off_save_failure");
    expect(failed["events"]).toBe("save");
    expect(failed["events"]).not.toContain("invalidate_model_cache");
  });

  it("keeps the first click open across a queued dictation paste refresh", { timeout: 180_000 }, () => {
    const clicked = facts(binary, "click_during_refresh");
    expect(clicked["tracking"]).toBe("1");
    expect(clicked["cancelled"]).toBe("0");
    expect(clicked["root_same"]).toBe("1");
    expect(clicked["backing_rows"]).toBe("21");
    expect(Number(clicked["min_rows"])).toBeGreaterThan(0);
  });

  it("keeps the tracked menu open when a refresh lands in the open menu", { timeout: 180_000 }, () => {
    const opened = facts(binary, "open_menu_refresh");
    expect(opened["tracking"]).toBe("1");
    expect(opened["cancelled"]).toBe("0");
    expect(opened["root_same"]).toBe("1");
    expect(opened["backing_rows"]).toBe("21");
    expect(Number(opened["min_rows"])).toBeGreaterThan(0);
  });

  it("starts with a minimal menu when the full menu cannot be built", { timeout: 180_000 }, () => {
    const failed = facts(binary, "build_failure");
    expect(failed["build_failed"]).toBe("0");
    expect(failed["tray_stored"]).toBe("1");
    expect(failed["backing_rows"]).toBe("4");
    expect(failed["signature"]).toContain("Practice");
    expect(failed["signature"]).toContain("My words");
    expect(failed["signature"]).toContain("Settings");
    expect(failed["signature"]).toContain("Quit gloss");
    expect(Number(failed["warns"])).toBeGreaterThan(0);
    expect(failed["rows_after_recovery"]).toBe("21");
    expect(failed["root_same"]).toBe("1");
    expect(failed["tracking"]).toBe("1");
  });

  it("keeps the affected item without a shortcut when the accelerator is invalid", { timeout: 180_000 }, () => {
    const bad = facts(binary, "bad_accelerator");
    expect(bad["build_ok"]).toBe("1");
    expect(bad["backing_rows"]).toBe("21");
    expect(bad["signature"]).toContain("Check selected text");
    expect(bad["shortcut_present"]).toBe("0");
    expect(bad["messages"]).not.toContain("not-a-shortcut");
    expect(Number(bad["warns"])).toBeGreaterThan(0);
  });

  it("still starts with an icon when no native menu item can be created", { timeout: 180_000 }, () => {
    const failed = facts(binary, "all_items_failed");
    expect(failed["build_ok"]).toBe("1");
    expect(failed["tray_stored"]).toBe("1");
    expect(failed["backing_rows"]).toBe("0");
    expect(Number(failed["warns"])).toBeGreaterThan(0);
  });

  it("still starts with an icon when the menu root cannot be attached", { timeout: 180_000 }, () => {
    const failed = facts(binary, "root_failure");
    expect(failed["build_ok"]).toBe("1");
    expect(failed["tray_stored"]).toBe("1");
    expect(failed["backing_rows"]).toBe("0");
    expect(Number(failed["warns_before_recovery"])).toBeGreaterThan(0);
    expect(failed["rows_after_recovery"]).toBe("21");
    expect(failed["recovered"]).toBe("1");
  });

  it("logs each repeated build, update, append and dispatch failure once per kind", { timeout: 180_000 }, () => {
    const repeated = facts(binary, "repeated_errors_warn_once");
    expect(repeated["build_ok_all"]).toBe("1");
    expect(repeated["warns"]).toBe("8");
    const messages = repeated["messages"].split("|");
    expect(new Set(messages).size).toBe(8);
    expect(messages.every((line) => line.startsWith("[gloss] menu:"))).toBe(true);
    expect(repeated["messages"]).not.toMatch(/TextEdit|delay|receive|hotel|Control\+Alt\+G/);
    expect(repeated["backing_rows"]).toBe("21");
  });

  it("keeps working Practice, My words, Settings and Quit handlers on the minimal menu", { timeout: 180_000 }, () => {
    const minimal = facts(binary, "minimal_dispatch");
    expect(minimal["signature"]).toContain("Practice");
    expect(minimal["signature"]).toContain("My words");
    expect(minimal["signature"]).toContain("Settings");
    expect(minimal["signature"]).toContain("Quit gloss");
    expect(minimal["settings_opens"]).toBe("1");
    expect(minimal["exits"]).toBe("1");
    expect(Number(minimal["warns"])).toBeGreaterThan(0);
  });

  it("logs a failed menu update once and keeps the current menu", { timeout: 180_000 }, () => {
    const retried = facts(binary, "refresh_warn_once");
    expect(retried["backing_rows"]).toBe("21");
    expect(Number(retried["warns"])).toBe(1);
  });

  it("keeps the old full menu on a failed append and publishes on retry", { timeout: 180_000 }, () => {
    const retried = facts(binary, "retry_append");
    expect(retried["rows_after_failed_append"]).toBe("21");
    expect(retried["signature_after_failed_append"]).toContain("Stop dictation");
    expect(retried["rows_after_retry"]).toBe("21");
    expect(retried["signature_after_retry"]).toContain("Start dictation");
  });

  it("keeps the old full menu on a failed build and publishes on retry", { timeout: 180_000 }, () => {
    const retried = facts(binary, "retry_build");
    expect(retried["unchanged"]).toBe("1");
    expect(retried["rows_after_retry"]).toBe("21");
    expect(retried["retry_updated"]).toBe("1");
  });

  it("keeps the same root and row count across repeated refreshes", { timeout: 180_000 }, () => {
    const repeated = facts(binary, "repeated");
    expect(repeated["root_same"]).toBe("1");
    expect(repeated["rows_steady"]).toBe("1");
    expect(repeated["backing_rows"]).toBe("21");
  });

  it("retries a failed mutation even when content returns to the last published values", () => {
    const retried = facts(binary, "retry_reverted_content");
    expect(retried["rows_after_failure"]).toBe("42");
    expect(retried["rows_after_retry"]).toBe("21");
    expect(retried["restored"]).toBe("1");
    expect(retried["root_same"]).toBe("1");
    expect(retried["tracking"]).toBe("1");
  });

  it("never replaces or drops the attached root in the refresh path", () => {
    const source = productionSource();
    expect(source).toMatch(/\.menu\(root\)/);
    expect(source.indexOf(".menu(root)")).toBeLessThan(source.indexOf(".build(app)"));
    expect(source).toContain("fn publish_rows");
    // Exactly one guarded initial attachment may use set_menu, only when no
    // root is attached yet; the normal refresh path never swaps the root.
    expect(source.split(".set_menu(").length - 1).toBe(1);
    expect(source).toMatch(/held\.root\.is_none\(\)/);
    expect(source).toContain("fn publish_menu");
    const publishStart = source.indexOf("fn publish_menu(app:");
    expect(source.slice(publishStart).indexOf(".set_menu(")).toBe(-1);
  });
});
