import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Source-wiring regression: every hard privacy boundary in the Mac reader
// must erase the shared sentence cache (ModelSchedule::invalidate) and the
// runtime dismissals, and a lost field must not keep textual suggestions.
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

// Extracts a `Variant => { ... }` or `Variant => expr,` match arm body.
function armBody(fnSource: string, variant: string): string {
  const tag = variant;
  const at = fnSource.indexOf(tag);
  expect(at >= 0, `arm ${variant} exists`).toBe(true);
  const arrow = fnSource.indexOf("=>", at);
  expect(arrow >= 0, `arm ${variant} has a body`).toBe(true);
  const open = fnSource.indexOf("{", arrow);
  expect(open >= 0, `arm ${variant} has a body`).toBe(true);
  let depth = 0;
  for (let i = open; i < fnSource.length; i++) {
    if (fnSource[i] === "{") depth++;
    else if (fnSource[i] === "}") {
      depth--;
      if (depth === 0) return fnSource.slice(open, i + 1);
    }
  }
  throw new Error(`unbalanced braces in arm ${variant}`);
}

describe("hard privacy boundaries erase the shared model memory", () => {
  const runtime = read(RUNTIME);

  it("secure field (Focus::Nothing, indistinguishable from empty focus) invalidates", () => {
    const takeFocus = fnBody(runtime, "take_focus");
    const nothing = armBody(takeFocus, "Focus::Nothing");
    expect(nothing).toContain("invalidate()");
    expect(nothing).toContain("Dismissals::default()");
  });

  it("unreadable focus (text cannot be checked) invalidates", () => {
    const takeFocus = fnBody(runtime, "take_focus");
    const unreadable = armBody(takeFocus, "Focus::Unreadable");
    expect(unreadable).toContain("invalidate()");
    expect(unreadable).toContain("Dismissals::default()");
  });

  it("switched-off app (forget_app) invalidates and resets dismissals", () => {
    const body = fnBody(runtime, "forget_app");
    expect(body).toContain("invalidate()");
    expect(body).toContain("Dismissals::default()");
  });

  it("lock/secure surface (security_clear) invalidates and resets dismissals", () => {
    const body = fnBody(runtime, "security_clear");
    expect(body).toContain("invalidate()");
    expect(body).toContain("Dismissals::default()");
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
