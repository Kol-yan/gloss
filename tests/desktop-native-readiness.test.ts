import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

function source(path: string): string {
  return readFileSync(path, "utf8");
}

describe("desktop native readiness regressions", () => {
  it("tells the truth when the corrected text cannot be pasted or copied", () => {
    const check = source("desktop/src-tauri/src/check.rs");
    const failedFocus = check.slice(check.indexOf("!platform.activate(focus)"), check.indexOf("// When the app exposes its whole value"));
    expect(failedFocus).toMatch(/let copied = copy_to_clipboard\(&state, &corrected\)/);
    expect(failedFocus).toMatch(/if copied[\s\S]*?else/);
    expect(failedFocus).toContain("Couldn't return to your app or copy the corrected text");

    const pasteFailure = check.slice(check.indexOf("if selection::insert("), check.indexOf('log::info!("[gloss] apply: pasted the corrected text")'));
    expect(pasteFailure).toMatch(/let copied = copy_to_clipboard\(&state, &corrected\)/);
    expect(pasteFailure).toMatch(/if copied[\s\S]*?The corrected text is on the clipboard[\s\S]*?else/);
    expect(pasteFailure).toContain("Couldn't paste or copy the corrected text");
  });

  it("passes the app that was frontmost into Settings before activating gloss", () => {
    const state = source("desktop/src-tauri/src/state.rs");
    const windows = source("desktop/src-tauri/src/windows.rs");
    const settings = source("desktop/src/settings.ts");
    expect(state).toMatch(/#\[serde\(rename_all = "camelCase"\)\]\s*pub struct Overview/);
    expect(state).toMatch(/pub current_program: Option<String>/);
    const show = windows.slice(windows.indexOf("pub fn show_settings"), windows.indexOf("pub fn panel_visible"));
    expect(show).toContain("app_name(focused)");
    expect(show.indexOf("focused_app()")).toBeLessThan(show.indexOf("current_program"));
    expect(show.indexOf("current_program")).toBeLessThan(show.indexOf("set_activation_policy"));
    expect(settings).toContain("currentProgram: overview.currentProgram");
  });

  it("offers Microphone settings from microphone errors in the dictation island", () => {
    const html = source("desktop/dictation.html");
    const island = source("desktop/src/island.ts");
    expect(html).toMatch(/id="island-settings"[^>]*hidden/);
    expect(island).toMatch(/settings\.hidden\s*=\s*!\(presentation\.page \|\| presentation\.microphone\)/);
    expect(island).toContain('settings.dataset.microphone = String(presentation.microphone)');
    expect(island).toMatch(/open_microphone_settings/);
  });

  it("removes the unused tray flash action", () => {
    const tray = source("desktop/src-tauri/src/tray.rs");
    expect(tray).not.toMatch(/pub fn flash\s*\(/);
    expect(tray).not.toContain("use std::thread;");
    expect(tray).not.toContain("use std::time::Duration;");
  });
});
