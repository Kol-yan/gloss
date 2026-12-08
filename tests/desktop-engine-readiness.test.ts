import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("desktop production engine test readiness", () => {
  it("resolves Node before the engine clears the child environment and skips only a missing bundle", () => {
    const engine = readFileSync("desktop/src-tauri/src/engine.rs", "utf8");
    expect(engine).toMatch(/fn resolve_node_executable\(/);
    expect(engine).toMatch(/fn production_layout_from\(/);
    expect(engine).toMatch(/resolve_node_executable\(configured_node, path_var\.as_deref\(\)\)/);
    expect(engine).toMatch(/Err\(reason\) => panic!\("the production engine bundle exists but cannot run/);
    expect(engine).toContain("node_resolution_returns_an_absolute_path_before_the_child_env_is_cleared");
    expect(engine).toContain("production_layout_fails_when_the_bundle_exists_but_node_is_missing");
    expect(engine).toMatch(/command\.env_clear\(\)/);
  });

  it("captures both embedded server streams through the bounded engine log", () => {
    const engine = readFileSync("desktop/src-tauri/src/engine.rs", "utf8");
    const logging = readFileSync("desktop/src-tauri/src/logging.rs", "utf8");
    expect(engine).toContain(".stdout(Stdio::piped())");
    expect(engine).toContain(".stderr(Stdio::piped())");
    expect(engine).toContain("logging::capture_engine_output");
    expect(engine).not.toContain(".stdout(Stdio::null())");
    expect(engine).not.toContain(".stderr(Stdio::null())");
    expect(logging).toContain('const ENGINE_LOG_NAME: &str = "engine.log"');
    expect(logging).toContain("ENGINE_LOG_REDACTED_LINE");
    expect(logging).toContain("rotate_engine_files");
  });
});
