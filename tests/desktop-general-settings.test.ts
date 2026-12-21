import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { checkAsYouTypeNote, generalStatus, hiddenGeneralNotice, permissionView, tipShift } from "../desktop/src/general-view";
import { learningJournalExportMessage, learningJournalImportFailureMessage } from "../desktop/src/learning-journal";
import type { Account } from "../desktop/src/types";

const OUTDATED_NOTICE = "This workspace uses your own OpenRouter key, which the desktop app cannot send yet.";
const ACCESSIBILITY_DETAIL = "Allow gloss to control your computer for checks and the dictation key, then try again.";

function account(notice: string | null, extra: Partial<Account> = {}): Account {
  return {
    signedIn: true, displayName: "Learner", accessMode: "byok", aiEnabled: true, checks: null,
    dictationSeconds: null, notice, remembered: true, shortcutPressed: false, ...extra,
  };
}

describe("General status line", () => {
  it("shows a shortcut error first and hides both outdated notices", () => {
    expect(generalStatus({ shortcutError: "That shortcut is in use.", account: account("Some notice") }))
      .toEqual({ text: "That shortcut is in use.", kind: "error" });
    for (const notice of [OUTDATED_NOTICE, ACCESSIBILITY_DETAIL]) {
      expect(hiddenGeneralNotice(notice)).toBe(true);
      expect(generalStatus({ shortcutError: null, account: account(notice) })).toBeNull();
    }
  });

  it("passes other notices and returns null when nothing is wrong", () => {
    expect(hiddenGeneralNotice("Sign in again to keep your learning history.")).toBe(false);
    expect(generalStatus({ shortcutError: null, account: account("Sign in again to keep your learning history.") }))
      .toEqual({ text: "Sign in again to keep your learning history.", kind: "notice" });
    expect(generalStatus({ shortcutError: null, account: account(null) })).toBeNull();
  });

  it("never shows quota numbers", () => {
    const quotas = account(null, {
      checks: { used: 2, limit: 9 },
      dictationSeconds: { used: 60, limit: 900 },
    });
    expect(generalStatus({ shortcutError: null, account: quotas })).toBeNull();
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
    expect(checkAsYouTypeNote(base)).toBe("Waiting for Accessibility");
  });
  it("is silent when granted, switched off, or not on macOS", () => {
    expect(checkAsYouTypeNote({ os: "macos", accessibility: "granted", settings: { checkAsYouType: true } } as never)).toBe("");
    expect(checkAsYouTypeNote({ os: "macos", accessibility: "missing", settings: { checkAsYouType: false } } as never)).toBe("");
    expect(checkAsYouTypeNote({ os: "windows", accessibility: "notRequired", settings: { checkAsYouType: true } } as never)).toBe("");
  });
  it("opens Practice from General through the browser handoff, not the editor", () => {
    const html = readFileSync("desktop/settings.html", "utf8");
    const general = html.slice(html.indexOf('<main data-page="general">'), html.indexOf('<main data-page="shortcuts" hidden>'));
    expect(general).toContain('id="open-practice"');
    expect(general).toContain(">Open Practice</button>");
    const settings = readFileSync("desktop/src/settings.ts", "utf8");
    expect(settings).toContain('openPractice.addEventListener("click", () => void invoke("open_practice"))');
    expect(settings).not.toContain('openPractice.addEventListener("click", () => void invoke("open_editor"))');
    const commands = readFileSync("desktop/src-tauri/src/commands.rs", "utf8");
    expect(commands).toContain("pub fn open_practice(app: AppHandle)");
    expect(commands).toContain("tray::open_practice(&app)");
    expect(readFileSync("desktop/src-tauri/src/tray.rs", "utf8")).toContain('PRACTICE_PATH: &str = "/practice"');
    expect(readFileSync("desktop/src-tauri/src/lib.rs", "utf8")).toContain("commands::open_practice,");
  });
  it("offers Chrome by bundle and a copied fresh link beside Open Practice, with errors shown", () => {
    const windows = readFileSync("desktop/src-tauri/src/windows.rs", "utf8");
    expect(windows).toContain('CHROME_BUNDLE_ID: &str = "com.google.Chrome"');
    // Chrome is addressed by bundle ID through NSWorkspace, not the open command's -a flag
    // (the opener plugin's `with` shells out to the open command with -a <program>).
    expect(windows).toContain("URLForApplicationWithBundleIdentifier(&bundle_id)");
    expect(windows).toContain("openURLs_withApplicationAtURL_configuration_completionHandler");
    expect(windows).not.toContain("open_url(url, Some(CHROME_BUNDLE_ID))");
    expect(windows).toContain('settings_page_from_url("gloss://settings/general"), Some("general")');
    expect(windows).toContain("create_browser_handoff(&server, &secret, path)");
    expect(windows).toContain("clipboard.write_text(&url, true)");
    // The launch waits for the NSWorkspace completion handler: a failed
    // LaunchServices open is an error, never a false "opened".
    expect(windows).toContain("RcBlock::new(move |app: *mut NSRunningApplication, error: *mut NSError|");
    expect(windows).toContain("Some(&completion)");
    expect(windows).not.toContain("completionHandler(\n        &urls,\n        &app_url,\n        &configuration,\n        None,");
    expect(windows).toContain("receiver.recv_timeout(std::time::Duration::from_secs(15))");
    expect(windows).toContain("CHROME_OPEN_FAILED");
    // The handoff URL host is captured before the mint await, so a server
    // change mid-flight cannot send the code to another origin.
    const mint = windows.slice(windows.indexOf("mint_practice_handoff_url"), windows.indexOf("open_url_in_chrome"));
    expect(mint.indexOf("origin_string(&server)")).toBeGreaterThan(-1);
    expect(mint.indexOf("origin_string(&server)")).toBeLessThan(mint.indexOf("create_browser_handoff(&server, &secret, path).await"));
    expect(mint).not.toContain("state.origin()");
    // The general page is a real Settings page the linked-page handler accepts.
    const aiSettings = readFileSync("desktop/src/ai-settings.ts", "utf8");
    expect(aiSettings).toContain('const PAGES: readonly Page[] = ["general",');
    expect(aiSettings).toContain("if (!name || !PAGES.includes(name as Page)) return;");
    expect(aiSettings).toContain('show("general")');
    expect(windows).not.toContain("open_url(url, None::<&str>)\n    }\n    let url = format!");
    const settings = readFileSync("desktop/src/settings.ts", "utf8");
    expect(settings).toContain('"open_practice_in_chrome"');
    expect(settings).toContain('"copy_practice_signin_link"');
    expect(settings).toContain("practiceStatus.textContent = errorMessage(failure)");
    const html = readFileSync("desktop/settings.html", "utf8");
    expect(html).toContain('id="open-practice-chrome"');
    expect(html).toContain('id="copy-signin-link"');
  });
  it("shows the Settings failure where the button is", () => {
    const html = readFileSync("desktop/settings.html", "utf8");
    expect(html).toContain('id="accessibility-error"');
    expect(readFileSync("desktop/src/settings.ts", "utf8")).toContain("run(accessibility, accessibilityError");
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
    "Select text in any app, then press the shortcut.",
    "Tap to start or stop, or hold while speaking.",
    "Dictation needs it. macOS asks the first time you dictate.",
    "Paste it into the browser extension to connect it by hand.",
    "Your words, progress and practice. They stay on this Mac.",
    "gloss needs it to check text in other apps and to hear the dictation key.",
    "Dictation needs it to hear you.",
  ];

  it("has the title, both shortcut rows with Change, and the permission rows", () => {
    expect(general).toContain('<h2 class="title">General</h2>');
    for (const id of ["general-check-key", "general-dictation-key", "change-check-key", "change-dictation-key", "microphone",
      "microphone-row", "microphone-allowed", "microphone-not-asked", "accessibility-status"]) {
      expect(general).toContain(`id="${id}"`);
    }
    expect(general.match(/>Change<\/button>/g)).toHaveLength(2);
    expect(general).toContain("Open System Settings");
  });

  it("has the Accessibility alert with its own button, hidden until it is needed", () => {
    expect(general).toMatch(/<section id="accessibility-alert" class="permission-alert" role="alert" hidden>/);
    expect(general).toContain("Accessibility is off");
    expect(general).toMatch(/<button id="accessibility" type="button" class="alert-button">Open System Settings<\/button>/);
  });

  it("has the Microphone alert with its own button and the row states, all hidden until known", () => {
    expect(general).toMatch(/<section id="microphone-alert" class="permission-alert" role="alert" hidden>/);
    expect(general).toContain("Microphone access is off");
    expect(general).toMatch(/<button id="microphone-alert-button" type="button" class="alert-button">Open System Settings<\/button>/);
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
    for (const title of titles) expect(words(title)).toBeLessThanOrEqual(4);
  });

  it("keeps every button to 3 words or fewer", () => {
    const labels = [...general.matchAll(/<button[^>]*>([^<]+)<\/button>/g)].map((match) => match[1]!);
    expect(labels.length).toBeGreaterThan(0);
    for (const label of labels) {
      // The Advanced editor entry is the one named route out of Settings.
      if (label.trim() === "Open the gloss editor" || label.trim() === "Open Practice in Chrome") continue;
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

  it("shifts left by a rounded negative when the box ends past the window", () => {
    expect(tipShift({ left: 700, right: 810, width: 110 }, 800)).toBe(-18);
    expect(tipShift({ left: 700, right: 810, width: 110 }, 800, 10)).toBe(-20);
  });
});

describe("General behavior and styles", () => {
  it("wires Change, Copy and Escape-to-hide-tooltip in settings.ts", () => {
    const settings = readFileSync("desktop/src/settings.ts", "utf8");
    expect(settings).toContain('[data-nav="shortcuts"]');
    expect(settings).toContain("navigator.clipboard.writeText");
    expect(settings).toContain("1500");
    expect(settings).toContain('"Escape"');
    expect(settings).toContain("open-editor");
    expect(settings).toContain('"open_editor"');
    expect(settings).toContain("server.style.width = `calc(${server.value.length}ch + 2px)`");
    expect(settings).toContain('document.addEventListener("focusin"');
    expect(settings).toContain('document.addEventListener("mouseover"');
    expect(settings).toContain("fitTip");
  });

  it("reports learning journal export and import lines", () => {
    expect(learningJournalExportMessage("/a/b/history.json")).toBe("Saved as history.json.");
    expect(learningJournalImportFailureMessage(null)).toBe("That file could not be imported. Nothing changed.");
  });

  it("keeps the General card at 580 px and the sidebar footer at the logo size", () => {
    const css = readFileSync("desktop/src/general.css", "utf8");
    expect(css).toContain("max-width: calc(580px + 64px);");
    expect(css).toMatch(/\.settings \.side-foot \.brand-tile \{\s*width: 20px;\s*height: 20px;/);
    expect(css).toMatch(/@media \(max-width: 760px\) \{\s*\.settings \.side-foot \{\s*display: none;/);
  });
});
