import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("dictation shortcut guidance", () => {
  it("D.8 explains tap and hold in the tray, settings and first-use steps", () => {
    const tray = readFileSync("desktop/src-tauri/src/tray.rs", "utf8").toLowerCase();
    const settings = readFileSync("desktop/settings.html", "utf8").toLowerCase();
    const readme = readFileSync("desktop/README.md", "utf8").toLowerCase();

    for (const copy of [tray, settings, readme]) {
      expect(copy).toContain("tap");
      expect(copy).toContain("hold");
    }
    expect(tray).toContain("tap or hold");
    // Without a key the menu row promises none.
    expect(tray).toMatch(/if settings::dictation_key_is_off\(shortcut\) \{\s*action\.into\(\)/);
    expect(readFileSync("desktop/src-tauri/src/settings.rs", "utf8")).toContain('RIGHT_COMMAND_DICTATION: &str = "RightCommand"');
  });
});
