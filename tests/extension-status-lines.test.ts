import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkToast, saveToast } from "../extension/lib/router.mjs";
import { MAC_ONLY, accountLines, checksLine, extensionSwitchLine } from "../extension/lib/status.mjs";

describe("extension account lines", () => {
  it("does not ask for the Mac app when connected to its engine on this computer", () => {
    const lines = accountLines({ ok: true, byok: true, aiEnabled: true, origin: "http://127.0.0.1:43180" });
    expect(lines.text).toBe("Connected to gloss for Mac");
    expect(lines.note).toBe("");
  });

  it("does not point a remote own-key server to the Mac app", () => {
    const status = { ok: true, byok: true, aiEnabled: true, origin: "https://gloss.example" };
    const lines = accountLines(status);
    expect(lines.text).toBe("Connected to gloss");
    expect(lines.note).toBe("");
    expect(accountLines({ ...status, aiEnabled: false }).note).toBe("Cloud checks are paused right now.");
  });

  it("says what works without the Mac app and what needs it", () => {
    const status = { ok: false, error: "no_app" };
    expect(accountLines(status)).toEqual({
      text: "Spelling and grammar work.", note: "AI and My words need gloss for Mac.", openApp: false, getMac: true,
    });
    // With the switch off nothing is checked, so the first line must not say so.
    expect(accountLines(status, false)).toMatchObject({ text: "AI and My words need gloss for Mac.", note: "", getMac: true });
  });

  it("offers no app where there is none", () => {
    const status = { ok: false, error: "mac_only" };
    expect(accountLines(status)).toEqual({ text: "Spelling and grammar work.", note: MAC_ONLY, openApp: false, macOnly: true });
    expect(accountLines(status, false)).toMatchObject({ text: MAC_ONLY, note: "" });
    for (const line of [extensionSwitchLine(true, false), extensionSwitchLine(false, false),
      checksLine({ offHere: true }, null, false), checksLine({ pausedHere: true }, null, false)]) expect(line).not.toMatch(/Mac/u);
    expect(readFileSync("extension/content/writing-controller.js", "utf8")).toContain(`MAC_ONLY_NOTE = "${MAC_ONLY}"`);
    for (const toast of [saveToast({ ok: false, error: "mac_only" }, "word"), checkToast("mac_only")]) expect(toast).not.toHaveProperty("action");
  });

  it("says that the Mac app is closed, and that it is coming back", () => {
    expect(accountLines({ ok: false, error: "app_closed" }).text).toBe("Not connected. Open gloss for Mac.");
    expect(accountLines({ ok: false, error: "app_closed", starting: true }).text).toBe("Reconnecting to gloss for Mac…");
  });
});
