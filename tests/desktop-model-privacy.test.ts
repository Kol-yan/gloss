import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Source-wiring regression: every hard privacy boundary in the Mac reader
// must erase the shared sentence cache (ModelSchedule::invalidate), and a
// lost field must drop textual suggestions. Locks can retain dismissal keys.
// Robust function-body extraction (brace matching), no line numbers.

const RUNTIME = "desktop/src-tauri/src/auto_check/runtime.rs";

function read(path: string): string {
  return readFileSync(path, "utf8");
}

// Extracts the balanced-brace body of `fn name` (first match), so edits
// above or below never shift the assertions.
function fnBody(source: string, name: string): string {
  const head = new RegExp(`fn\\s+${name}\\b[^\\{]*\\{`);
  const match = head.exec(source);
  expect(match, `fn ${name} exists`).toBeDefined();
  let depth = 0;
  const start = match!.index + match![0].length - 1;
  for (let i = start; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced braces in fn ${name}`);
}

describe("hard privacy boundaries erase the shared model memory", () => {
  const runtime = read(RUNTIME);

  it("empty and unreadable focus share a fresh privacy gate before the own-key exception", () => {
    const takeFocus = fnBody(runtime, "take_focus");
    expect(takeFocus).toContain("Focus::Nothing => self.take_missing_focus(app_name, None)");
    expect(takeFocus).toContain("self.take_missing_focus(app_name, Some((frame, text_role)))");
    const missing = fnBody(runtime, "take_missing_focus");
    expect(missing).toContain("self.denied_clear()");
    expect(missing.indexOf("fresh_writing_allowed")).toBeGreaterThanOrEqual(0);
    expect(missing.indexOf("fresh_writing_allowed")).toBeLessThan(missing.indexOf("self.denied_clear()"));
    expect(missing.indexOf("self.denied_clear()")).toBeLessThan(missing.indexOf("preserve_missing_focus"));
    const denied = fnBody(runtime, "denied_clear");
    expect(denied).toContain("if !state.platform.writing_access_allowed()");
    expect(denied).toMatch(/if soft\s*\{\s*self\.soft_detach\(\);\s*\}\s*else\s*\{\s*self\.security_clear\(\);/);
  });

  it("ordinary focus loss detaches without invalidating session memory", () => {
    const missing = fnBody(runtime, "take_missing_focus");
    expect(missing).not.toContain("invalidate()");
    expect(missing).not.toContain("Dismissals::default()");
    expect(missing.indexOf("preserve_missing_focus")).toBeGreaterThanOrEqual(0);
    expect(missing.indexOf("preserve_missing_focus")).toBeLessThan(missing.indexOf("clear_current_field(CompactHideReason::FocusLost)"));
  });

  it("explicit forget resets dismissals and clears the app", () => {
    const body = fnBody(runtime, "forget_app");
    expect(body).toContain("self.clear_app(reason)");
    expect(body).toContain("Dismissals::default()");
  });

  it("lock or a secure surface clears text and fences late replies while retaining dismissal keys", () => {
    const body = fnBody(runtime, "security_clear");
    expect(body).toContain("self.clear_app(CompactHideReason::Privacy)");
    expect(body).toContain("self.last_decision = None");
    expect(body).not.toContain("self.forget_app(");
    expect(body).not.toContain("Dismissals::default()");
    const clear = fnBody(runtime, "clear_app");
    expect(clear).toContain("self.clear_current_field(reason)");
    expect(clear).toContain("invalidate()");
    expect(clear).toContain("emit_check_reset");
  });

  it("AX field changes and detaches retire grants without inferring human input from the caret", () => {
    const field = fnBody(runtime, "take_field");
    expect(field).toContain("let check_focus_changed = !same_field || editable_changed;");
    expect(field).toMatch(/if check_focus_changed \|\| text_changed \|\| lease_changed\s*\{\s*self\.with_state\(crate::text_epoch::clear_authorizations\)/);
    expect(field).not.toContain("authorize_occurrences");
    expect(fnBody(runtime, "clear_current_field")).toContain("crate::text_epoch::clear_authorizations");
  });

  it("checking switched off (settings_changed) invalidates", () => {
    const body = fnBody(runtime, "settings_changed");
    expect(body).toContain("invalidate()");
  });

  it("revoked permission (stop_for_permission) invalidates", () => {
    const body = fnBody(runtime, "stop_for_permission");
    expect(body).toContain("invalidate()");
  });

  it("a disabled-program list write erases memory even when another app is in front", () => {
    const body = fnBody(read("desktop/src-tauri/src/commands.rs"), "save_disabled_programs");
    expect(body).toContain("invalidate_model_cache()");
    expect(body.indexOf("save(&state, next)?")).toBeLessThan(body.indexOf("invalidate_model_cache()"));
    expect(body.indexOf("invalidate_model_cache()")).toBeLessThan(body.indexOf("settings_changed(&app)"));
  });

  it("writing-model/provider-key change still routes to invalidate_model_cache", () => {
    const commands = read("desktop/src-tauri/src/commands.rs");
    expect(commands).toContain("invalidate_model_cache()");
    expect(commands).toContain("writing_context_changed");
  });

  it("losing the field drops suggestions, layout and cards, not just marks", () => {
    const body = fnBody(runtime, "clear_current_field");
    expect(body).toContain("self.suggestions.clear()");
    expect(body).toContain("self.layout = Layout::default()");
    expect(body).toContain("self.cards = CardView::default()");
  });
});
