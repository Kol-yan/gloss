import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const PANEL_RS = join(
  __dirname,
  "../desktop/src-tauri/src/platform/panel.rs",
);
const WINDOWS_RS = join(
  __dirname,
  "../desktop/src-tauri/src/windows.rs",
);

function panelRs(): string {
  return readFileSync(PANEL_RS, "utf8");
}

function windowsRs(): string {
  return readFileSync(WINDOWS_RS, "utf8");
}

it("synchronizes activation prevention through the guarded native setter", () => {
  const source = panelRs();
  expect(source).toContain("_setPreventsActivation:");
  expect(source).toContain("respondsToSelector");
});

it("keeps the original window instance without class or level swaps", () => {
  const source = panelRs();
  expect(source).not.toContain("object_setClass");
  expect(source).not.toContain("setLevel");
});

it("exposes an injectable activation sequence carrying the synced boolean", () => {
  const source = panelRs();
  expect(source).toContain("run_activation_sequence");
  expect(source).toContain("sync_prevents");
  expect(source).toContain("prevents_activation: bool");
});

it("actively clears prevention on the focused panel path", () => {
  const source = panelRs();
  expect(source).toContain("apply_for_focused_window");
  expect(source).not.toContain("apply_style_mask_only");
  const windows = windowsRs();
  expect(windows).toContain("make_non_activating_for_focused_panel");
  expect(windows).toContain("apply_for_focused_window");
  const take = windows.slice(windows.indexOf("fn show_panel_with_focus"));
  expect(take).toContain("set_focus");
});

it("records native identity for all suggestion surfaces only", () => {
  const windows = windowsRs();
  expect(windows).toContain("is_suggestion_window_number");
  expect(windows).toContain("matches_recorded_suggestion_number");
  expect(windows).toContain("recorded_badge_window_number");
  expect(windows).toContain("CARD_WINDOW_NUMBER");
  expect(windows).toContain("PANEL_WINDOW_NUMBER");
  expect(windows).not.toMatch(/record_window_number\("settings"/);
  expect(windows).not.toMatch(/record_window_number\("dictation"/);
});
