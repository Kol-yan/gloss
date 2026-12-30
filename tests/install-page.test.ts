import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import InstallPage from "@/app/install/page";
import { statusLineFor } from "@/shared/suggestions/ui/status-line";
import { NotReady } from "@/features/download/not-ready";
import { HELP, MACOS_MINIMUM } from "@/features/landing/facts";
import { accountLines } from "../extension/lib/status.mjs";

const help = readFileSync(join(process.cwd(), "docs/help.md"), "utf8");
const flatHelp = help.replace(/\s+/gu, " ");

describe("install page", () => {
  const html = renderToStaticMarkup(createElement(InstallPage));
  const text = html.replace(/<[^>]+>/gu, " ").replaceAll("&amp;", "&").replace(/\s+/gu, " ").trim();

  it("is read in ten seconds", () => {
    expect(text.split(" ").length).toBeLessThanOrEqual(90);
  });

  it("gives the Mac download, the requirement and the one step macOS needs", () => {
    const mac = html.slice(html.indexOf('id="mac"'), html.indexOf('id="extension"'));
    expect(mac).toContain('href="/download/mac"');
    expect(mac).toContain(`macOS ${MACOS_MINIMUM} or later, Apple silicon`);
    // The button has another name on older systems; the help page says the same.
    expect(mac).toContain("<strong>Done</strong> (<strong>Cancel</strong> on macOS 13 and 14)");
    expect(mac).toContain("System Settings \u2192 Privacy &amp; Security and choose <strong class=\"whitespace-nowrap\">Open Anyway</strong> at the bottom");
  });

  it("gives the extension in three steps", () => {
    const extension = html.slice(html.indexOf('id="extension"'));
    expect(extension).toContain('href="/download/extension"');
    expect(extension.match(/<li>/gu)).toHaveLength(3);
    for (const name of ["keep the folder", "chrome://extensions", "Developer mode", "Load unpacked"]) expect(extension).toContain(name);
  });

  it("confesses nothing and teaches nobody to open an app", () => {
    expect(text).not.toMatch(/not signed|Developer ID|paid|drag|Applications|Terminal|Quit|permission|Microphone|provider key/iu);
  });

  it("links the rest in one quiet line, and nowhere into the hosted demo", () => {
    expect(HELP).toBe("https://github.com/Kol-yan/gloss/blob/main/docs/help.md");
    expect(html).toContain(`href="${HELP}"`);
    expect(html).not.toMatch(/href="\/(onboarding|editor|practice|settings)/);
    // Help in the Mac app opens the same page.
    expect(readFileSync(join(process.cwd(), "desktop/src-tauri/src/app_links.rs"), "utf8")).toContain(`HELP_URL: &str = "${HELP}"`);
  });
});

describe("the help page", () => {
  it("covers updates, the blocked launch, permissions, removal and building", () => {
    for (const heading of ["## Update", "### macOS does not open the app", "## Remove", "## Build from source"]) expect(help).toContain(`\n${heading}\n`);
    expect(help).toContain("xattr -dr com.apple.quarantine /Applications/gloss.app");
    expect(flatHelp).toContain("(**Cancel** on macOS 13 and 14)");
    expect(flatHelp).toContain("Your words, settings and keys stay.");
    expect(flatHelp).toContain("**Microphone**: for dictation");
  });

  it("names the controls as the app and the extension do", () => {
    const line = statusLineFor({ kind: "permission_off", permission: "accessibility" });
    expect([line?.text, line?.action?.label]).toEqual(["Off", "Allow"]);
    expect(flatHelp).toContain("If **Access to your apps** says **Off**, choose **Allow**. If it says **All apps**");
    const settings = readFileSync(join(process.cwd(), "desktop/settings.html"), "utf8");
    expect(settings).toContain('<span class="setting-name">Access to your apps</span>');
    expect(settings).toContain('data-state="on">All apps</span>');
    const tray = readFileSync(join(process.cwd(), "desktop/src-tauri/src/tray.rs"), "utf8");
    for (const name of ['"help-menu", "Help"', '"Report a problem\u2026"', '"Quit gloss"']) expect(tray).toContain(name);
    expect(flatHelp).toContain("**Help \u2192 Report a problem**");
    expect(help).toContain(accountLines({ ok: true, byok: true, aiEnabled: true, origin: "http://127.0.0.1:4000" }).text);
  });
});

describe("removing gloss", () => {
  const commands = [...help.slice(help.indexOf("\n## Remove\n")).matchAll(/```bash\n\s*(.+)\n\s*```/gu)].map((match) => match[1]);
  const hosts = readFileSync(join(process.cwd(), "desktop/src-tauri/src/browser_link/hosts.rs"), "utf8");
  // Every folder the app writes its file for a browser to.
  const folders = [...hosts.matchAll(/"([^"\n]*NativeMessagingHosts)"/g)].map((match) => match[1])
    .filter((folder, index, all) => folder.includes("/") && all.indexOf(folder) === index);

  it("deletes the app's files of every browser and its data, and nothing else", () => {
    expect(commands).toHaveLength(2);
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
