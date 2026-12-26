import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { loginLine, updateNote, windowNotice } from "../desktop/src/general-view";
import type { Account } from "../desktop/src/types";
import { statusKeepsIconDot, statusLineFor, statusLineIsShort } from "../src/shared/suggestions/ui/status-line";

const read = (path: string) => readFileSync(path, "utf8");
const html = read("desktop/settings.html");
const general = html.slice(html.indexOf('<main data-page="general">'), html.indexOf('<main data-page="shortcuts" hidden>'));
const everyday = general.slice(0, general.indexOf('<details id="advanced"'));
const advanced = general.slice(general.indexOf('<details id="advanced"'), general.indexOf("</details>"));
const settings = read("desktop/src/settings.ts");
const lib = read("desktop/src-tauri/src/lib.rs");

const account = (notice: string | null): Account => ({
  signedIn: true, displayName: "You", accessMode: "byok", aiEnabled: true, checks: null,
  dictationSeconds: null, notice, remembered: true, shortcutPressed: false,
});

describe("Open at login", () => {
  it("shows a switch for what macOS says, never for what gloss once saved", () => {
    expect(loginLine("on", null)).toBeNull();
    expect(loginLine("off", null)).toBeNull();
    expect(everyday).toMatch(/<div id="login-row" class="setting-row" hidden>/);
    expect(read("desktop/src-tauri/src/settings.rs")).not.toMatch(/at_login/);
  });

  it("leads to macOS when it was turned off there", () => {
    expect(loginLine("blocked", null)).toMatchObject({
      severity: "warn", text: "Off in macOS", action: { id: "open-login-items", label: "Open System Settings" },
    });
  });

  it("says when macOS did not accept the change instead of showing it as done", () => {
    const refused = loginLine("off", true);
    expect(refused).toMatchObject({ text: "Not saved", action: { id: "open-login-items" } });
    expect(refused?.reason).toContain("Login Items");
    expect(loginLine("on", true)).toBeNull();
    expect(loginLine("on", false)).toMatchObject({ text: "Not saved" });
  });

  it("reads the state again whenever the window comes to the front", () => {
    expect(settings).toMatch(/window\.addEventListener\("focus", \(\) => void login\.refresh\(\)\)/);
  });
});

describe("Opening gloss again", () => {
  it("answers the macOS reopen event and offers Settings under Command-comma", () => {
    expect(lib).toContain("RunEvent::Reopen { .. } => windows::reopen(app)");
    expect(lib).toMatch(/builder\.menu\(tray::app_menu\)/);
    expect(read("desktop/src-tauri/src/tray.rs")).toContain('SETTINGS_KEY: &str = "CmdOrCtrl+,"');
  });
});

describe("A new version", () => {
  const notice = (over: Record<string, unknown> = {}) =>
    windowNotice({ account: account(null), engineProblem: null, newVersion: "0.1.0-alpha.2", ...over } as never);

  it("is one short line at the bottom of the window that only opens the page", () => {
    expect(notice()).toMatchObject({
      severity: "good", text: "Version 0.1.0-alpha.2 is out", action: { id: "open-update", label: "Update" }, autoHideMs: null,
    });
    expect(notice()?.reason).toBe("Opens the download page. You install it yourself.");
    expect(statusLineIsShort(notice()!)).toBe(true);
    expect(statusKeepsIconDot(notice())).toBe(false);
    expect(notice({ newVersion: null })).toBeNull();
    expect(notice({ newVersion: undefined })).toBeNull();
  });

  it("waits behind a real problem and gives an outdated app its way out", () => {
    expect(notice({ account: account("Can't reach gloss at http://127.0.0.1:1.") })?.text).toBe("Offline");
    expect(notice({ account: account("Update gloss for Mac.") })).toMatchObject({
      severity: "warn", text: "Update gloss for Mac", action: { id: "open-update", label: "Update" },
    });
    const newer = "A newer version of gloss created your saved data. Install the latest gloss to open it. Nothing was changed.";
    expect(notice({ account: account(newer), engineProblem: newer })).toMatchObject({ severity: "error", action: { id: "open-update" } });
  });

  it("says Up to date only after GitHub answered and only while checking is on", () => {
    const note = (versionChecked: boolean, newVersion: string | null, checkForUpdates = true) =>
      updateNote({ versionChecked, newVersion, settings: { checkForUpdates } } as never);
    expect(note(true, null)).toBe("Up to date");
    expect(note(false, null)).toBe("");
    expect(note(true, "0.1.0-alpha.2")).toBe("");
    expect(note(true, null, false)).toBe("");
  });

  it("can be switched off, and says who is asked and what stays here", () => {
    expect(everyday).toContain('id="check-for-updates"');
    expect(everyday).toContain('aria-label="Once a day gloss asks GitHub for the newest version. Nothing you write is sent."');
    expect(settings).toContain('"set_check_for_updates"');
  });

  it("asks GitHub without the headers gloss sends to its own server", () => {
    const updates = read("desktop/src-tauri/src/updates.rs");
    expect(updates).toContain('.user_agent("gloss-desktop")');
    expect(updates).not.toMatch(/client_label|x-gloss-client|\.session\(|learner/iu);
  });
});

describe("Help and Logs", () => {
  it("puts Help and updates in sight and the technical rows last, in a card of their own", () => {
    for (const id of ["open-help", "report-problem", "check-for-updates"]) {
      expect(everyday).toContain(`id="${id}"`);
      expect(advanced).not.toContain(`id="${id}"`);
    }
    const cards = advanced.split('<section class="card"').slice(1);
    expect(cards).toHaveLength(3);
    expect(cards[0]).toContain('id="keep-secrets"');
    for (const id of ["copy-signin-link", "learning-journal", "open-editor", "forget-texts"]) expect(cards[1]).toContain(`id="${id}"`);
    for (const id of ["server", "show-logs"]) expect(cards[2]).toContain(`id="${id}"`);
  });

  it("warns that a log names apps before the person sends it", () => {
    expect(advanced).toContain('aria-label="They name the apps you use, never your text. Look before you share them."');
  });

  it("says in the row when something could not be opened", () => {
    for (const id of ["help-error", "logs-error"]) expect(general).toContain(`<p id="${id}" class="row-error" role="alert"></p>`);
  });

  it("fills only the product and the version of the form, whose fields exist", () => {
    const links = read("desktop/src-tauri/src/app_links.rs");
    const form = read(".github/ISSUE_TEMPLATE/bug.yml");
    expect([...links.matchAll(/append_pair\("(\w+)"/g)].map((match) => match[1])).toEqual(["template", "product", "version"]);
    for (const id of ["product", "version"]) expect(form).toContain(`id: ${id}\n`);
    expect(form).toContain("- Mac app\n");
  });
});

describe("The shared words", () => {
  it("keep every new line to five words", () => {
    for (const problem of [
      { kind: "new_version", version: "10.20.30-alpha.11" }, { kind: "login_item_off" }, { kind: "login_item_refused" },
    ] as const) expect(statusLineIsShort(statusLineFor(problem)!)).toBe(true);
  });
});
