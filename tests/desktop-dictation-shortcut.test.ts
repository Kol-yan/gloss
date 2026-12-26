import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("dictation shortcut guidance", () => {
  it("D.8 explains tap and hold in the tray, settings, onboarding, and first-use steps", () => {
    const tray = readFileSync("desktop/src-tauri/src/tray.rs", "utf8").toLowerCase();
    const settings = readFileSync("desktop/settings.html", "utf8").toLowerCase();
    const onboarding = readFileSync("desktop/src/ai-view.ts", "utf8").toLowerCase();
    const readme = readFileSync("desktop/README.md", "utf8").toLowerCase();

    for (const copy of [tray, settings, readme]) {
      expect(copy).toContain("tap");
      expect(copy).toContain("hold");
    }
    expect(tray).toContain("tap or hold");
    // Without a key the menu row promises none.
    expect(tray).toMatch(/if settings::dictation_key_is_off\(shortcut\) \{\s*action\.into\(\)/);
    // The first launch names the key itself: nobody has chosen another one yet.
    expect(onboarding).toContain("hold the right command key, speak and let go");
    expect(readFileSync("desktop/src-tauri/src/settings.rs", "utf8")).toContain('RIGHT_COMMAND_DICTATION: &str = "RightCommand"');
  });
});
