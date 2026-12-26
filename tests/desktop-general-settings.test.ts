import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  accessLine, accessSectionTip, checkAsYouTypeNote, extensionLinkLabel, hiddenGeneralNotice, permissionView, shortcutProblemRows, tipShift, windowNotice,
} from "../desktop/src/general-view";
import { learningJournalExportMessage, learningJournalImportFailureMessage } from "../desktop/src/learning-journal";
import { statusLineFor } from "../src/shared/suggestions/ui/status-line";
import type { Account } from "../desktop/src/types";

const OUTDATED_NOTICE = "This workspace uses your own OpenRouter key, which the desktop app cannot send yet.";
const ACCESSIBILITY_DETAIL = "Allow gloss again for checks and the dictation key.";

function account(notice: string | null, extra: Partial<Account> = {}): Account {
  return {
    signedIn: true, displayName: "Learner", accessMode: "byok", aiEnabled: true, checks: null,
    dictationSeconds: null, notice, remembered: true, shortcutPressed: false, ...extra,
  };
}

describe("The line at the bottom of the window", () => {
  const notice = (text: string | null, engineProblem: string | null = null) =>
    windowNotice({ account: account(text), engineProblem });

  it("says a new version in the shared words, before anything else", () => {
    expect(notice("Update gloss for Mac.")).toMatchObject({ severity: "warn", text: "Update gloss for Mac", action: { label: "Check again" } });
    expect(notice("Update your gloss server.")?.text).toBe("Update your gloss server");
    const newer = "A newer version of gloss created your saved data. Install the latest gloss to open it. Nothing was changed.";
    expect(notice(newer, newer)).toEqual({ severity: "error", text: "Update gloss for Mac", action: null, reason: newer, autoHideMs: null });
  });

  it("is empty when nothing is wrong, for outdated notices and for quotas", () => {
    expect(notice(null)).toBeNull();
    expect(notice(null, "gloss is starting.")).toBeNull();
    for (const text of [OUTDATED_NOTICE, ACCESSIBILITY_DETAIL]) {
      expect(hiddenGeneralNotice(text)).toBe(true);
      expect(notice(text)).toBeNull();
    }
    const quotas = account(null, { checks: { used: 2, limit: 9 }, dictationSeconds: { used: 60, limit: 900 } });
    expect(windowNotice({ account: quotas, engineProblem: null })).toBeNull();
  });

  it("keeps every other notice short, with its sentence behind the ?", () => {
    expect(notice("Can't reach gloss at http://127.0.0.1:3000. Check that the server is running.")?.text).toBe("Offline");
    expect(notice("Your workspace has ended. Try again to reconnect.")).toMatchObject({ text: "Signed out", action: { id: "retry" } });
    expect(notice("Cloud checking is switched off on this server right now.")).toMatchObject({ text: "AI checks are off", action: null });
    expect(notice("Something new.")).toMatchObject({ text: "gloss needs attention", reason: "Something new." });
  });

  it("never carries a shortcut or a permission: those have their own rows", () => {
    expect(windowNotice({ account: account(null), engineProblem: null, shortcutError: "In use.", microphone: "missing" } as never)).toBeNull();
    const html = readFileSync("desktop/settings.html", "utf8");
    expect(html.match(/class="window-status"/g)).toHaveLength(1);
    expect(html.indexOf('id="window-status"')).toBeGreaterThan(html.indexOf('id="ai-root"'));
    expect(readFileSync("desktop/src/styles.css", "utf8")).toMatch(/\.settings\.page-failed \.window-status,/);
  });
});

describe("Shortcut rows", () => {
  const rows = (dictationShortcut: string, shortcutError: string | null) =>
    shortcutProblemRows({ shortcutError, settings: { dictationShortcut } } as never);
  it("blames the row whose keys could not be taken", () => {
    expect(rows("RightCommand", "That shortcut is already used by another app.")).toEqual(["check"]);
    expect(rows("Control+Alt+D", "That shortcut is already used by another app.")).toEqual(["check", "dictation"]);
    expect(rows("Control+Alt+D", null)).toEqual([]);
  });
  it("has a place for the problem beside each shortcut and none at the page's end", () => {
    const html = readFileSync("desktop/settings.html", "utf8");
    const page = html.slice(html.indexOf('<main data-page="shortcuts" hidden>'), html.indexOf('<main data-page="blocklist" hidden>'));
    for (const id of ["dictation-problem", "duration-problem", "check-problem"]) expect(page).toContain(`id="${id}"`);
    expect(page).not.toContain("shortcut-error");
    expect(page).not.toContain("dictation-error");
  });
});

describe("General permission view", () => {
  it("maps granted, missing and not-required permissions", () => {
    expect(permissionView({ os: "macos", accessibility: "granted", microphone: "granted" }))
      .toEqual({ accessibility: "allowed", microphone: "allowed", macos: true });
    expect(permissionView({ os: "macos", accessibility: "missing", microphone: "missing" }))
      .toEqual({ accessibility: "off", microphone: "off", macos: true });
    expect(permissionView({ os: "windows", accessibility: "notRequired", microphone: "notRequired" }))
      .toEqual({ accessibility: "allowed", microphone: "none", macos: false });
  });

  it("never calls access to a few apps full access", () => {
    expect(permissionView({ os: "macos", accessibility: "partial", microphone: "granted" }).accessibility).toBe("some");
    const line = (accessibility: string, failed = false) =>
      accessLine({ os: "macos", accessibility, accessSection: "System & App Protection Override" } as never, failed);
    expect(line("granted")).toBeNull();
    expect(line("partial")).toMatchObject({ severity: "warn", text: "Some apps", action: { id: "open-accessibility", label: "Allow all apps" } });
    expect(line("missing")).toMatchObject({ severity: "error", text: "Off", action: { label: "Allow" } });
    expect(line("missing", true)?.reason).toContain("Privacy & Security, System & App Protection Override");
    expect(accessLine({ os: "linux", accessibility: "missing" } as never, false)).toBeNull();
  });

  it("names the row in plain words and the macOS section behind the ?", () => {
    const html = readFileSync("desktop/settings.html", "utf8");
    const row = html.slice(html.indexOf('id="accessibility-row"'), html.indexOf('id="login-row"'));
    expect(row).toContain('<span class="setting-name">Access to your apps</span>');
    expect(row).toContain('data-state="on">All apps</span>');
    expect(accessSectionTip("System & App Protection Override")).toBe("In macOS this is System & App Protection Override.");
    expect(accessSectionTip(undefined)).toBe("In macOS this is Accessibility.");
  });

  it("shows the microphone state the system reports and never guesses Allowed", () => {
    expect(permissionView({ os: "macos", accessibility: "granted", microphone: "notAsked" }).microphone).toBe("notAsked");
    // An app version that cannot read the access sends no microphone field.
    expect(permissionView({ os: "macos", accessibility: "granted" }).microphone).toBe("unknown");
  });

  it("reports non-macOS platforms as not macOS, whatever the permission", () => {
    expect(permissionView({ os: "linux", accessibility: "granted" }).macos).toBe(false);
    expect(permissionView({ os: "linux", accessibility: "missing" }).macos).toBe(false);
  });
});

describe("Check as I type versus macOS consent", () => {
  const base = { os: "macos", accessibility: "missing", settings: { checkAsYouType: true } } as never;
  it("waits visibly while consent is off but the preference is on", () => {
    expect(checkAsYouTypeNote(base)).toBe("Waiting for access");
  });
  it("is silent when granted, switched off, or not on macOS", () => {
    expect(checkAsYouTypeNote({ os: "macos", accessibility: "granted", settings: { checkAsYouType: true } } as never)).toBe("");
    expect(checkAsYouTypeNote({ os: "macos", accessibility: "missing", settings: { checkAsYouType: false } } as never)).toBe("");
    expect(checkAsYouTypeNote({ os: "windows", accessibility: "notRequired", settings: { checkAsYouType: true } } as never)).toBe("");
  });
  it("has one Open Practice button that opens the default browser", () => {
    const html = readFileSync("desktop/settings.html", "utf8");
    const general = html.slice(html.indexOf('<main data-page="general">'), html.indexOf('<main data-page="shortcuts" hidden>'));
    expect(general).toContain('id="open-practice"');
    expect(general.match(/>Open Practice</g)).toHaveLength(1);
    expect(html).not.toContain("Open Practice in Chrome");
    expect(html).not.toContain("open-practice-chrome");
    const settings = readFileSync("desktop/src/settings.ts", "utf8");
    expect(settings).toContain('runRowAction(openPractice, practiceStatus, "open_practice")');
    expect(settings).not.toContain("Practice opened");
    const commands = readFileSync("desktop/src-tauri/src/commands.rs", "utf8");
    expect(commands).toContain("crate::windows::open_practice(&app).await");
    expect(commands).not.toContain("open_practice_in_chrome");
    const handlers = readFileSync("desktop/src-tauri/src/lib.rs", "utf8");
    expect(handlers).toContain("commands::open_practice,");
    expect(handlers).not.toContain("open_practice_in_chrome");
    expect(readFileSync("desktop/src-tauri/src/tray.rs", "utf8")).toContain('PRACTICE_PATH: &str = "/practice"');
  });
  it("keeps Copy sign-in link in Advanced, with each failure under its own row", () => {
    const html = readFileSync("desktop/settings.html", "utf8");
    const advanced = html.slice(html.indexOf('<details id="advanced"'), html.indexOf("</details>", html.indexOf('<details id="advanced"')));
    expect(advanced).toContain('id="copy-signin-link"');
    expect(html.match(/id="copy-signin-link"/g)).toHaveLength(1);
    expect(advanced).toContain('<p id="signin-link-error" class="row-error" role="alert"></p>');
    expect(html).toContain('<p id="practice-status" class="row-error" role="alert"></p>');
    const settings = readFileSync("desktop/src/settings.ts", "utf8");
    expect(settings).toContain('"copy_practice_signin_link"');
    expect(settings).toContain("problem.textContent = errorMessage(failure)");
    const css = readFileSync("desktop/src/general.css", "utf8");
    expect(css).toMatch(/\.row-error:empty \{\s*display: none;/);
  });
  it("opens the editor page from the tray item named Open gloss editor", () => {
    const tray = readFileSync("desktop/src-tauri/src/tray.rs", "utf8");
    expect(tray).toContain('MenuItem::with_id(app, "open", "Open gloss editor"');
    expect(tray).toContain('"open" => open_editor(app)');
    expect(tray).toMatch(/pub fn open_editor\(app: &AppHandle\) \{\s*open_local_page\(app, "\/editor"\);/);
  });
  it("says in the row that System Settings did not open", () => {
    expect(statusLineFor({ kind: "permission_off", permission: "accessibility", settingsFailed: true })).toMatchObject({
      text: "Settings did not open", action: { id: "open-accessibility", label: "Allow" },
    });
    expect(readFileSync("desktop/src/settings.ts", "utf8")).toContain("accessibilitySettingsFailed = true");
  });
});

describe("General page markup", () => {
  const html = readFileSync("desktop/settings.html", "utf8");
  const general = html.slice(html.indexOf('<main data-page="general">'), html.indexOf('<main data-page="shortcuts" hidden>'));
  const sidebar = html.slice(html.indexOf('<nav class="side"'), html.indexOf("</nav>"));
  const advancedOpening = /<details id="advanced"[^>]*>/.exec(html)?.[0] ?? "";
  const advanced = html.slice(html.indexOf(advancedOpening), html.indexOf("</details>", html.indexOf(advancedOpening)));
  const marks = [
    "A small gloss badge appears beside the field with the number of fixes.",
    "Off stops the dictation key only. Start dictation in the menu bar still works.",
    "Deletes the checks and suggestions gloss keeps. Your words and progress stay.",
    "Dictation needs it. macOS asks the first time you dictate.",
    "Paste it into the browser extension to connect it by hand.",
    "Your words, progress and practice. They stay on this Mac.",
    "Paste the link into that browser. It works once.",
    "Once a day gloss asks GitHub for the newest version. Nothing you write is sent.",
    "They name the apps you use, never your text. Look before you share them.",
  ];

  it("has the title, the permission rows and one dictation switch, but no keys", () => {
    expect(general).toContain('<h2 class="title">General</h2>');
    for (const id of ["dictation-enabled", "microphone",
      "microphone-row", "microphone-allowed", "microphone-not-asked", "accessibility-row"]) {
      expect(general).toContain(`id="${id}"`);
    }
    expect(general).not.toMatch(/keycap|>Change<|check-key|dictation-key/);
    expect(general).toContain("Open System Settings");
  });

  it("says a missing permission in its own row, with no banner above the page", () => {
    expect(html).not.toContain("permission-alert");
    expect(html).not.toContain('id="status"');
    const permissions = general.slice(general.indexOf('id="permissions"'), general.indexOf('id="login-row"'));
    expect(general.indexOf('id="permissions"')).toBeGreaterThan(general.indexOf('id="general-main"'));
    for (const id of ["microphone-problem", "accessibility-problem"]) expect(permissions).toContain(`<span id="${id}" hidden></span>`);
    expect(general).toMatch(/<span id="microphone-allowed" class="permission-result" hidden>/);
    expect(general).toMatch(/<span id="microphone-not-asked" class="permission-note" hidden>Not asked yet<\/span>/);
    expect(general).toMatch(/<button id="microphone" type="button" class="link-button" hidden>Open System Settings<\/button>/);
  });

  it("shows each ? explanation exactly once", () => {
    for (const text of marks) {
      expect(general.split(`aria-label="${text}"`)).toHaveLength(2);
      expect(general.split(`role="tooltip">${text}</span>`)).toHaveLength(2);
    }
  });

  it("keeps Advanced collapsed and holds the engine address and both learning history buttons", () => {
    expect(advancedOpening).toBe('<details id="advanced" class="advanced">');
    expect(advancedOpening).not.toMatch(/\sopen\b/);
    expect(advanced).toContain('id="server"');
    expect(advanced).toContain('id="copy-server"');
    expect(advanced).toContain('id="export-learning-journal"');
    expect(advanced).toContain('id="import-learning-journal"');
    expect(advanced).toContain("Advanced");
  });

  it("has no hint text and no application-data sentence, but keeps the Advanced editor button", () => {
    expect(general).not.toMatch(/class="[^"]*\bhint\b/);
    expect(html).toContain('id="open-editor"');
    expect(html).toContain("Open the gloss editor");
    expect(html).not.toContain("application-data");
  });

  it("puts the logo and version in the sidebar footer, not in General", () => {
    expect(sidebar).toContain('class="side-foot"');
    expect(sidebar).toContain('src="/brand/logo.svg"');
    expect(sidebar).toContain('id="version"');
    // The engine's version stays in what "Copy version" copies.
    expect(sidebar).not.toContain("engine-version");
    expect(readFileSync("desktop/src/settings.ts", "utf8")).toContain("clipboard.writeText(versionDetails(latestOverview))");
    expect(general).not.toContain('id="version"');
    expect(general).not.toContain('<header class="brand">');
    expect(general).not.toContain('<footer class="footer">');
  });

  it("links the General stylesheet after the shared one", () => {
    expect(html).toContain('<link rel="stylesheet" href="/src/general.css" />');
    expect(html.indexOf('href="/src/styles.css"')).toBeLessThan(html.indexOf('href="/src/general.css"'));
  });
});

describe("General copy limits", () => {
  const html = readFileSync("desktop/settings.html", "utf8");
  const general = html.slice(html.indexOf('<main data-page="general">'), html.indexOf('<main data-page="shortcuts" hidden>'));
  const words = (text: string) => text.trim().split(/\s+/).length;

  it("keeps every ? explanation to 25 words or fewer", () => {
    const texts = [...general.matchAll(/class="q"[^>]*aria-label="([^"]+)"/g)].map((match) => match[1]!);
    expect(texts.length).toBeGreaterThan(0);
    for (const text of texts) expect(words(text)).toBeLessThanOrEqual(25);
  });

  it("keeps every row title to 4 words or fewer", () => {
    const titles = [...general.matchAll(/class="setting-name"[^>]*>([^<]+)</g)].map((match) => match[1]!);
    expect(titles.length).toBeGreaterThan(0);
    for (const title of titles) {
      // Fewer words would not say what stays out of what.
      if (title === "Keep keys and card numbers out of AI") continue;
      expect(words(title)).toBeLessThanOrEqual(4);
    }
  });

  it("keeps every button to 3 words or fewer", () => {
    const labels = [...general.matchAll(/<button[^>]*>([^<]+)<\/button>/g)].map((match) => match[1]!);
    expect(labels.length).toBeGreaterThan(0);
    for (const label of labels) {
      // The Advanced editor entry is the one named route out of Settings.
      if (label.trim() === "Open the gloss editor") continue;
      expect(words(label)).toBeLessThanOrEqual(3);
    }
  });
});

describe("Tip shift", () => {
  it("returns 0 for width 0 or a fitting box", () => {
    expect(tipShift({ left: 10, right: 100, width: 0 }, 800)).toBe(0);
    expect(tipShift({ left: 100, right: 200, width: 100 }, 800)).toBe(0);
  });

  it("shifts right when the box starts left of the margin", () => {
    expect(tipShift({ left: 2, right: 100, width: 98 }, 800)).toBe(6);
  });

  it("keeps clear of the sidebar, which would cut the text", () => {
    expect(tipShift({ left: 170, right: 390, width: 220 }, 920, 8, 188)).toBe(26);
    expect(tipShift({ left: 200, right: 420, width: 220 }, 920, 8, 188)).toBe(0);
    expect(readFileSync("desktop/src/tips.ts", "utf8")).toContain('closest(".content")');
  });

  it("shifts left by a rounded negative when the box ends past the window", () => {
    expect(tipShift({ left: 700, right: 810, width: 110 }, 800)).toBe(-18);
    expect(tipShift({ left: 700, right: 810, width: 110 }, 800, 10)).toBe(-20);
  });
});

describe("General behavior and styles", () => {
  it("wires the way to Shortcuts, Copy and Escape-to-hide-tooltip in settings.ts", () => {
    const settings = readFileSync("desktop/src/settings.ts", "utf8");
    expect(settings).toContain('[data-nav="shortcuts"]');
    expect(settings).toContain("navigator.clipboard.writeText");
    expect(settings).toContain("1500");
    expect(settings).toContain("open-editor");
    expect(settings).toContain('"open_editor"');
    expect(settings).toContain("server.style.width = `calc(${server.value.length}ch + 2px)`");
    expect(settings).toContain("installTips();");
    const tips = readFileSync("desktop/src/tips.ts", "utf8");
    expect(tips).toContain('"Escape"');
    expect(tips).toContain('document.addEventListener("focusin"');
    expect(tips).toContain('document.addEventListener("mouseover"');
    expect(tips).toContain("fitTip");
  });

  it("reports learning journal export and import lines", () => {
    expect(learningJournalExportMessage("/a/b/history.json")).toBe("Saved as history.json.");
    expect(learningJournalImportFailureMessage(null)).toBe("That file could not be imported. Nothing changed.");
  });

  it("keeps every settings card at 580 px and the sidebar footer at the logo size", () => {
    const css = readFileSync("desktop/src/general.css", "utf8");
    expect(css).toMatch(/\.settings \.content main \{\s*max-width: calc\(580px \+ 64px\);/);
    expect(css).toMatch(/\.settings \.side-foot \.brand-tile \{\s*width: 20px;\s*height: 20px;/);
    expect(css).toMatch(/@media \(max-width: 760px\) \{\s*\.settings \.side-foot \{\s*display: none;/);
  });
});

describe("the browser extension's line", () => {
  it("names one of three states, and nothing on an app without the link", () => {
    expect(extensionLinkLabel("connected")).toBe("Extension connected");
    expect(extensionLinkLabel("reconnecting")).toBe("Extension reconnecting\u2026");
    expect(extensionLinkLabel("none")).toBe("Extension not connected");
    expect(extensionLinkLabel(undefined)).toBe("");
  });
});
