import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "..");
const read = (file: string) => readFileSync(path.join(root, file), "utf8");

describe("release workflows", () => {
  const release = read(".github/workflows/release.yml");
  const desktop = read(".github/workflows/desktop-macos.yml");
  const ci = read(".github/workflows/ci.yml");
  const config = JSON.parse(read("release-please-config.json")) as Record<string, unknown>;

  it("runs the automatic release step only when RELEASES_ENABLED is true", () => {
    expect(release).toMatch(/if: github\.event_name == 'workflow_dispatch' \|\| vars\.RELEASES_ENABLED == 'true'/);
    expect(release).toContain("workflow_dispatch:");
  });

  it("creates drafts and publishes only after the files are attached", () => {
    expect(config.draft).toBe(true);
    expect(config["force-tag-creation"]).toBe(true);
    expect(release).toMatch(/gh release create "\$TAG" --draft/);
    expect(release).toMatch(/publish:\s+needs: \[plan, desktop, extension\]/);
    expect(release).toContain("--draft=false");
    expect(desktop).not.toContain("release edit");
  });

  it("builds the extension release file with the real packager, not by zipping the source folder", () => {
    expect(release).toContain("npm run extension:zip");
    expect(release).toContain("harper_wasm_bg.wasm");
    expect(release).toContain("writing-local-checker");
    expect(release).not.toMatch(/zip -r/);
  });

  it("does not move GitHub's latest release to a product", () => {
    expect(release).not.toContain("keep-desktop-latest");
    expect(release).not.toMatch(/--latest(?!=false)/);
    expect(desktop).not.toMatch(/--latest/);
  });

  it("creates the engine folder before the Rust checks on a clean checkout", () => {
    const create = desktop.indexOf("mkdir -p src-tauri/engine");
    expect(create).toBeGreaterThan(-1);
    expect(create).toBeLessThan(desktop.indexOf("cargo test"));
  });

  it("lints the commits of a push without the published history", () => {
    expect(ci).toContain("scripts/commitlint-push.sh");
    expect(ci).toContain("npm run check:docs");
  });
});
