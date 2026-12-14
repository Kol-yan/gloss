import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Structural evidence for the compact lifecycle. The real decisions are
// verified by the Rust unit tests in compact_policy.rs and the runtime. This file asserts the shipped sources wire
// the production policy through every close path, so a silent revert to the
// old unconditional-close runtime fails fast. The old runtime called none
// of these helpers and passed no reason codes.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const policy = readFileSync(
  join(root, "desktop", "src-tauri", "src", "auto_check", "compact_policy.rs"),
  "utf8",
);
const runtime = readFileSync(
  join(root, "desktop", "src-tauri", "src", "auto_check", "runtime.rs"),
  "utf8",
);
const windows = readFileSync(join(root, "desktop", "src-tauri", "src", "windows.rs"), "utf8");
const check = readFileSync(join(root, "desktop", "src-tauri", "src", "check.rs"), "utf8");

describe("compact lifecycle runs the production policy", () => {
  it("AppDeactivated asks the policy instead of closing", () => {
    expect(runtime).toContain("NoticeKind::AppDeactivated");
    expect(runtime).toContain("compact_policy::notice_closes");
    // The deactivation arm documents that it never closes here.
    const arm = runtime.slice(runtime.indexOf("Notice::AppDeactivated"));
    expect(arm).toContain(".is_none()");
  });

  it("activation switches go through activation_closes with the source pid", () => {
    expect(runtime).toContain("compact_policy::activation_closes");
    expect(runtime).toContain("compact_source_pid");
    expect(runtime).toContain("ActivationKind::OtherFront");
    expect(runtime).toContain("ActivationKind::OwnFront");
  });

  it("source geometry notices check retained identity or geometry before clearing", () => {
    expect(runtime).toContain("fn compact_snapshot");
    // Destroyed and moved geometry is routed before notice_field, so the own
    // key gate of value and focus notices never keeps a drawn position.
    expect(runtime).toContain("Notice::ElementDestroyed | Notice::WindowMoved | Notice::WindowResized");
    expect(runtime).toContain("self.source_geometry_changed(notice, now)");
    expect(runtime).toContain("compact_policy::geometry_closes(kind)");
    expect(runtime).toContain("self.hide_context.same_element != Some(true)");
    expect(runtime).toContain("self.source_check() != Some(false)");
    expect(runtime).toContain("compact_policy::notice_closes(NoticeKind::SelectionChanged, snap)");
    expect(runtime).toContain("NoticeKind::SelectionChanged");
  });

  it("stale blur never touches the open compact", () => {
    expect(check).toContain("compact_is_open()");
    const blur = check.slice(check.indexOf("pub fn on_blur"));
    const guard = blur.indexOf("compact_is_open()");
    const dismiss = blur.indexOf("dismiss_with_reason");
    expect(guard).toBeGreaterThanOrEqual(0);
    expect(dismiss).toBeGreaterThanOrEqual(0);
    expect(guard).toBeLessThan(dismiss);
  });

  it("position-only presses close only from the source pid", () => {
    expect(policy).toContain("fn press_closes");
    expect(runtime).toContain("compact_policy::press_closes(snap)");
    const arm = runtime.slice(runtime.indexOf("fn source_pressed"));
    expect(arm).toContain("compact_source_pid");
    expect(arm).toContain("origin_pid");
    expect(arm).toContain("current_pid");
  });
});

describe("every native hide carries a static reason code", () => {
  it("the policy publishes a stable text-free code per reason", () => {
    for (const code of [
      "source-edited",
      "source-field-changed",
      "source-click-or-type",
      "other-app",
      "privacy",
      "escape",
      "accept-dismiss",
      "panel-dismiss",
    ]) {
      expect(policy).toContain(`"${code}"`);
    }
  });

  it("native hides carry a reason and the reader's diagnostic context", () => {
    expect(windows).toContain("pub fn hide_panel");
    expect(windows).toContain("reason: impl Into<HideReason>");
    expect(windows).toContain("reason={reason}");
    expect(windows).toContain("pub fn hide_card");
  });

  it("hover closes preserve the triggering event reason", () => {
    expect(runtime).toContain("fn apply_hover_with_reason");
    expect(runtime).toContain("self.close_card(reason)");
    expect(runtime).toContain('self.apply_hover_with_reason(&effects, reason.as_str())');
  });

  it("the reader passes the typed reason through without logging text", () => {
    expect(runtime).toContain("let code = self.hide_context.reason(reason.as_str());");
    expect(runtime).toContain("windows::hide_panel(&app, code)");
    expect(runtime).toContain("CompactHideReason::PanelDismiss");
    expect(runtime).toContain("CompactHideReason::SourceClickedOrTyped");
    expect(runtime).toContain("CompactHideReason::OtherApp");
  });
});
