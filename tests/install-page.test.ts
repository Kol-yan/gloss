import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { binary } from "harper.js/binary";
import { describe, expect, it } from "vitest";
import InstallPage from "@/app/install/page";
import { accessScreen } from "../desktop/src/first-run-view";
import { statusLineFor } from "@/shared/suggestions/ui/status-line";
import { NotReady } from "@/features/download/not-ready";
import { collectLints, createLinter } from "@/shared/writing/harper-lint";
import { mapLints } from "@/shared/writing/local-lint";

describe("install page", () => {
  const html = renderToStaticMarkup(createElement(InstallPage));

  it("gives the Mac steps, the quarantine command and both permissions", () => {
    expect(html).toContain("xattr -dr com.apple.quarantine /Applications/gloss.app");
    expect(html.indexOf("Open Anyway")).toBeGreaterThan(0);
    expect(html.indexOf("Open Anyway")).toBeLessThan(html.indexOf("Terminal"));
    expect(html).toContain("not signed with an Apple Developer ID yet");
    expect(html).toContain("<strong>Access to your apps</strong> (Accessibility in macOS)");
    expect(html).toContain("<strong>Microphone</strong>");
    expect(html).toContain('href="/download/mac"');
    expect(html).toContain("Mac with Apple silicon (M1 or newer); there is no Intel build");
  });

  it("names the access as the app does, with the macOS name beside it", () => {
    expect(html).not.toContain("Accessibility is off");
    const page = html.replace(/<[^>]+>/g, "").replaceAll("&amp;", "&");
    expect(page).toContain("If Settings → General in gloss says Off here, choose Allow next to it.");
    expect(page).toContain("When it says All apps, turn");
    // The same words on the screens of the app.
    const line = statusLineFor({ kind: "permission_off", permission: "accessibility" });
    expect([line?.text, line?.action?.label]).toEqual(["Off", "Allow"]);
    const settings = readFileSync(join(process.cwd(), "desktop/settings.html"), "utf8");
    expect(settings).toContain('<span class="setting-name">Access to your apps</span>');
    expect(settings).toContain('data-state="on">All apps</span>');
    const screen = accessScreen({ access: "missing", perApp: false, section: "Accessibility" });
    expect(html).toContain(`<strong>${screen?.title}</strong>`);
  });

  it("explains the blocked launch on every supported macOS, dictation and where to report a problem", () => {
    expect(html).toContain("<strong>Cancel</strong> on macOS 13 and 14");
    expect(html).toContain("about an hour after you tried to open the app");
    expect(html).toContain("hold the <strong>right Command</strong> key");
    expect(readFileSync(join(process.cwd(), "desktop/src-tauri/src/settings.rs"), "utf8")).toContain('RIGHT_COMMAND_DICTATION: &str = "RightCommand"');
    const tray = readFileSync(join(process.cwd(), "desktop/src-tauri/src/tray.rs"), "utf8");
    expect(tray).toContain('"help-menu", "Help"');
    expect(tray).toContain('"Report a problem\u2026"');
    expect(html).toContain("<strong>Help</strong> → <strong>Report a problem</strong>");
  });

  it("gives the extension steps for loading it by hand", () => {
    expect(html).toContain("chrome://extensions");
    expect(html).toContain("Developer mode");
    expect(html).toContain("Load unpacked");
    expect(html).toContain('href="/download/extension"');
    expect(html).toContain("Firefox 140 or newer: an unsigned preview");
    expect(html).toContain("If a part has no published");
  });

  it("names the stage, the macOS version and the Firefox status as the README does", () => {
    const readme = readFileSync(join(process.cwd(), "README.md"), "utf8");
    expect(html).toContain("Mac app (early alpha)");
    expect(html).toContain("Chrome extension (early alpha)");
    expect(readme.match(/\| Early alpha for /g)).toHaveLength(2);
    for (const text of [html, readme]) {
      expect(text).toContain("macOS 13.5 or later");
      expect(text).toContain("Firefox 140 or newer");
      expect(text).toContain("unsigned preview");
    }
  });

  it("says AI suggestions and My words need the Mac app or a server", () => {
    expect(html).toMatch(/AI suggestions and My words need the[\s\S]*Mac app[\s\S]*to be running/);
    expect(html).toContain("on-device checks only");
  });

  it("says which features need a key and where the web app runs", () => {
    expect(html).toContain("add a provider key in Settings → Providers");
    expect(html).toContain('href="https://github.com/Kol-yan/gloss#run-it-locally"');
  });

  it("leads from the first launch to a checked text", () => {
    const steps = [
      "drag", "Applications", "choose <strong>Done</strong>", "Open Anyway", "<strong>Open System Settings",
      "in TextEdit and pause", "menu bar", "add a provider key", "Control+Option+G",
    ].map((text) => html.indexOf(text));
    expect(steps).not.toContain(-1);
    expect(steps).toEqual([...steps].sort((a, b) => a - b));
    // The words on the buttons of the app and of the extension's popup.
    const settings = readFileSync(join(process.cwd(), "desktop/settings.html"), "utf8");
    expect(settings).toContain(">Open System Settings</button>");
    expect(settings).toContain(">Control+Option+G</kbd>");
    expect(readFileSync(join(process.cwd(), "desktop/src-tauri/src/tray.rs"), "utf8")).toContain('"Quit gloss"');
    expect(readFileSync(join(process.cwd(), "extension/lib/status.mjs"), "utf8")).toContain("Connected to gloss for Mac");
    expect(html).toContain("Connected to gloss for Mac");
    expect(html).toContain("Keep the folder");
  });

  it("gives a sentence to try that is corrected without a key", { timeout: 60_000 }, async () => {
    const samples = [...html.matchAll(/<q>([^<]+)<\/q>/g)].map((match) => match[1]);
    expect(samples).toEqual([samples[0], samples[0]]);
    const linter = await createLinter(binary);
    const fixes = mapLints(samples[0], await collectLints(linter, samples[0]), []);
    expect(fixes.map((fix) => [fix.original, fix.replacement])).toEqual([["go", "went"]]);
  });

  it("says how to update and what stays", () => {
    const update = html.slice(html.indexOf('id="update"'), html.indexOf('id="remove"'));
    expect(update).toContain("Quit gloss");
    expect(update).toContain("Your words, settings and keys stay");
    expect(update).toContain("Accessibility");
    expect(update).toContain("chrome://extensions");
  });

  it("links nowhere into the hosted demo", () => {
    expect(html).not.toMatch(/href="\/(onboarding|editor|practice|settings)/);
  });
});

describe("removing gloss", () => {
  const html = renderToStaticMarkup(createElement(InstallPage));
  const commands = [...html.slice(html.indexOf('id="remove"')).matchAll(/<pre[^>]*><code>([\s\S]*?)<\/code>/g)]
    .map((match) => match[1].replaceAll("&quot;", '"').replaceAll("&amp;", "&"));
  const guide = readFileSync(join(process.cwd(), "desktop/README.md"), "utf8");
  const hosts = readFileSync(join(process.cwd(), "desktop/src-tauri/src/browser_link/hosts.rs"), "utf8");
  // Every folder the app writes its file for a browser to.
  const folders = [...hosts.matchAll(/"([^"\n]*NativeMessagingHosts)"/g)].map((match) => match[1])
    .filter((folder, index, all) => folder.includes("/") && all.indexOf(folder) === index);

  it("deletes the app's files of every browser and its data, and nothing else", () => {
    expect(commands).toHaveLength(2);
    for (const command of commands) expect(guide).toContain(command);
    expect(folders).toHaveLength(8);
    const home = mkdtempSync(join(tmpdir(), "gloss-remove-"));
    try {
      const support = join(home, "Library/Application Support");
      const put = (file: string) => {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, "{}");
        return file;
      };
      const links = folders.map((folder) => put(join(support, folder, "li.gloss.desktop.json")));
      const others = [...folders.map((folder) => put(join(support, folder, "com.example.other.json"))),
        put(join(support, "gloss.other/keep.json")), put(join(home, "Library/Logs/other.log"))];
      const data = [put(join(support, "gloss.desktop/glossy.db")), put(join(home, "Library/Logs/gloss.desktop/engine.log"))];
      const run = (command: string) => execFileSync("bash", ["-c", command], { env: { ...process.env, HOME: home }, stdio: "pipe" });
      run(commands[0]);
      expect(links.filter((file) => existsSync(file))).toEqual([]);
      expect(data.every((file) => existsSync(file))).toBe(true);
      run(commands[1]);
      expect(data.filter((file) => existsSync(file))).toEqual([]);
      expect(others.every((file) => existsSync(file))).toBe(true);
      // Some browsers are not installed, or everything is gone already.
      for (const command of commands) run(command);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("not-ready pages", () => {
  it("say how to get each product now", () => {
    const mac = renderToStaticMarkup(createElement(NotReady, { product: "mac", download: { status: "none" } }));
    expect(mac).toContain("The Mac app is not published yet");
    expect(mac).toContain("desktop/README.md");
    const extension = renderToStaticMarkup(createElement(NotReady, { product: "extension", download: { status: "none" } }));
    expect(extension).toContain("The extension is not published yet");
    expect(extension).toContain("#browser-extension");
  });

  it("exist only for the two products, so any other address is a real 404", () => {
    const dir = join(process.cwd(), "src/app/download/not-ready");
    expect(readdirSync(dir).sort()).toEqual(["extension", "mac"]);
  });
});
