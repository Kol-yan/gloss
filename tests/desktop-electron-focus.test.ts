import { readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Structural evidence, not behaviour: the real behaviour is verified by the
// Rust unit tests in probe.rs (`cargo test`, run by the parent) and the
// macos.rs fixture tests driving the production `read_focus_from_checked`
// generic. This file only asserts that the shipped sources and fixtures are
// wired as the design requires, so a silent deletion or rename fails fast.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const probe = readFileSync(join(root, "desktop", "src-tauri", "src", "auto_check", "probe.rs"), "utf8");
const runtime = readFileSync(join(root, "desktop", "src-tauri", "src", "auto_check", "runtime.rs"), "utf8");
const macos = readFileSync(join(root, "desktop", "src-tauri", "src", "platform", "macos.rs"), "utf8");

function fixture(name: string) {
  const path = join(root, "desktop", "src-tauri", "tests", "fixtures", "accessibility", name);
  expect(existsSync(path), `${name} exists`).toBe(true);
  return JSON.parse(readFileSync(path, "utf8"));
}

describe("delayed Electron tree wiring (structural)", () => {
  it("declares the bounded warmup policy in probe.rs", () => {
    expect(probe).toContain("WARMUP_RETRY_DELAYS");
    expect(probe).toContain("Duration::from_millis(300)");
    expect(probe).toContain("Duration::from_millis(600)");
    expect(probe).toContain("Duration::from_millis(1200)");
    expect(probe).toContain("fn warmup_retry_delay");
    expect(probe).toContain("fn warmup_needs_retry");
    expect(probe).toContain("fn empty_focus_has_no_target");
  });

  it("keys retries on the current verdict, not the cached level", () => {
    const start = probe.indexOf("fn warmup_needs_retry");
    const body = probe.slice(start, probe.indexOf("\n}", start) + 2);
    expect(body).toContain("current");
    expect(body).not.toContain("stored");
  });

  it("runtime schedules warmup retries beyond the single 300ms probe", () => {
    expect(runtime).toContain("warmup_retry_delay");
    expect(runtime).toContain("warmup_needs_retry");
    expect(runtime).toContain("empty_focus_has_no_target");
  });

  it("read_focus denies a missing focused element before any read", () => {
    const body = macos.slice(macos.indexOf("pub fn read_focus()"));
    const denial = body.indexOf("return Focus::Nothing");
    const firstRead = body.indexOf("live_meta");
    expect(denial).toBeGreaterThanOrEqual(0);
    expect(firstRead).toBeGreaterThanOrEqual(0);
    expect(denial).toBeLessThan(firstRead);
  });

  it("ships synthetic Electron editor fixtures with an explicit assumed-shape basis", () => {
    for (const name of ["claude_axgroup_textarea_b_2000.json", "claude_axgroup_textarea_b_nogeom.json"]) {
      const tree = fixture(name);
      expect(tree.synthetic).toBe(true);
      expect(String(tree.synthetic_basis)).toContain("accessibility.md");
      expect(String(tree.synthetic_basis)).toContain("boundsForRange");
      expect(tree.role).toBe("AXGroup");
      const kids = tree.children as Array<{ role: string; editable: boolean }>;
      expect(kids.some((kid) => kid.role === "AXTextArea" && kid.editable)).toBe(true);
      expect(tree.reading.text_units).toBe(2500);
    }
  });

  it("declares the badge-only reason helper in probe.rs", () => {
    expect(probe).toContain("fn reason_for");
    expect(probe).toContain("reason=word-bounds-missing");
    expect(probe).toContain("attribute=AXBoundsForRange");
    expect(probe).toContain("mode=badge-only");
  });
  it("ships synthetic Electron fixtures with an explicit assumed-shape basis", () => {
    for (const name of ["electron_delayed_textarea.json", "electron_delayed_group.json"]) {
      const tree = fixture(name);
      expect(tree.synthetic).toBe(true);
      expect(String(tree.synthetic_basis)).toContain("accessibility.md");
      expect(["AXTextArea", "AXGroup"]).toContain(tree.role);
    }
  });
});
