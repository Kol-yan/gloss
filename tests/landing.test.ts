import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { captureEditorHref } from "@/features/landing/capture-handoff";
import { Landing } from "@/features/landing/landing";
import { AppHeader } from "@/components/app-header";

const mocks = vi.hoisted(() => ({ pathname: "/" }));
vi.mock("next/navigation", () => ({ usePathname: () => mocks.pathname, useRouter: () => ({ replace: vi.fn() }) }));

beforeEach(() => { vi.clearAllMocks(); mocks.pathname = "/"; });

describe("landing", () => {
  it("hands legacy captures to the editor without moving text into a query", () => {
    const href = captureEditorHref("#text=Some+private+text&untrusted=ignored");
    expect(href).toBe("/editor#text=Some+private+text");
    expect(captureEditorHref("#capture=too-long")).toBe("/editor#capture=too-long");
    expect(captureEditorHref("#text=" + "a".repeat(6001))).toBe("/editor#capture=too-long");
    expect(captureEditorHref("#tools")).toBeNull();
    expect(captureEditorHref("")).toBeNull();
  });

  it("renders the headline, the living line, the blocks and the three downloads", () => {
    const html = renderToStaticMarkup(createElement(Landing));
    expect(html).toContain("Write it right. Then make the words your own.");
    expect(html).toContain('class="word-line word-line-welcome"');
    expect(html).toContain('id="tools"');
    expect(html).toContain("Mac app");
    expect(html).toContain("early alpha for Apple silicon");
    expect(html).toContain("Chrome extension");
    expect(html).toContain("Source code");
    expect(html).toContain('href="/download/mac"');
    expect(html).toContain('href="/download/extension"');
    expect(html).toContain('href="https://github.com/Kol-yan/gloss"');
    expect(html).toContain('href="/install"');
    expect(html).toContain('href="/privacy"');
  });

  it("gives every tile the size of its picture", () => {
    const html = renderToStaticMarkup(createElement(Landing));
    const tiles = [...html.matchAll(/src="\/landing\/(tile-\w+\.png)"[^>]*width="(\d+)" height="(\d+)"/g)];
    expect(tiles).toHaveLength(3);
    for (const [, name, width, height] of tiles) {
      const png = readFileSync(path.join(process.cwd(), "public/landing", name));
      expect([png.readUInt32BE(16), png.readUInt32BE(20)], name).toEqual([Number(width), Number(height)]);
    }
  });

  it("keeps one documented command for the pictures of the README", () => {
    const read = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");
    expect(JSON.parse(read("package.json")).scripts.screenshots).toBe("tsx tests/readme-shots.ts");
    expect(read("docs/development.md")).toContain("npm run screenshots");
    const script = read("tests/readme-shots.ts");
    const pictures = [...read("README.md").matchAll(/src="(?:docs\/screenshots|public\/landing)\/([\w-]+\.png)"/g)].map((match) => match[1]);
    expect(pictures).toHaveLength(4);
    for (const picture of pictures) expect(script).toContain(`"${picture}"`);
  });

  it("carries the approved copy, the product stage with a poster and the learning heading", () => {
    const html = renderToStaticMarkup(createElement(Landing));
    expect(html).toContain("turns words from your own writing into practice.");
    expect(html).toContain("Free local grammar checks · Open source · Bring your own AI key for cloud features");
    expect(html).toContain("Turn the words you know into words you use.");
    expect(html).toContain("For everyone who writes in English.");
    expect(html).toContain("<b>Without a key:</b> grammar, spelling and punctuation checks on your device.");
    expect(html).toContain("<b>With your own AI key in the Mac app:</b> AI suggestions, dictation and practice.");
    expect(html).toContain("macOS 13.5 or later, Apple silicon (M1 or newer)");
    expect(html).toContain("Practice runs in the Mac app or on");
    expect(html).toContain('href="/install"');
    expect(html).toContain('href="/install#mac"');
    // True before the first release and after it: no link promises a file or a status.
    expect(html).not.toMatch(/Download status|>Status</);
    expect(html).toContain('src="/loop/gloss-hero-loop-poster.jpg"');
    expect(html).toContain('width="1280" height="800"');
    // The muted loop is mounted after hydration; the server markup holds the poster only.
    expect(html).not.toContain("<video");
    for (const name of ["tile-check.png", "tile-dictate.png", "tile-words.png"]) expect(html).toContain(`/landing/${name}`);
  });

  it("keeps the loop media under 3 MB in total", () => {
    const dir = path.join(process.cwd(), "public/loop");
    const total = ["gloss-hero-loop.mp4", "gloss-hero-loop.webm", "gloss-hero-loop-poster.jpg", "gloss-hero-phone.jpg"]
      .map((name) => statSync(path.join(dir, name)).size)
      .reduce((sum, size) => sum + size, 0);
    expect(total).toBeLessThan(3 * 1024 * 1024);
  });

  it("offers a phone the code instead of a Mac download, and a frame it can read", () => {
    const html = renderToStaticMarkup(createElement(Landing));
    const handheld = html.match(/<div class="[^"]*landing-handheld">(.*?)<\/div>/)?.[1] ?? "";
    expect(handheld).toContain("gloss runs on a Mac and in Chrome on a computer.");
    expect(handheld).toContain('href="https://github.com/Kol-yan/gloss"');
    expect(handheld).not.toMatch(/download|install/i);
    expect(html).toMatch(/<source media="\(max-width: 640px\)" srcSet="\/loop\/gloss-hero-phone\.jpg"/i);
    const css = readFileSync(path.join(process.cwd(), "src/features/landing/landing.css"), "utf8");
    expect(css).toMatch(/@media \(max-width: 640px\), [^{]+\{\s*\.landing-handheld \{\s*display: flex;\s*\}\s*\.landing-computer \{\s*display: none;/);
  });

  it("renders the same page when the demo switch is on", () => {
    const html = renderToStaticMarkup(createElement(Landing, { demo: true }));
    expect(html).toContain("Write it right. Then make the words your own.");
    expect(html).toContain('href="/download/mac"');
  });

  it("leads nowhere into the hosted demo", () => {
    const html = renderToStaticMarkup(createElement(Landing));
    const hrefs = [...html.matchAll(/href="([^"]*)"/g)].map((match) => match[1]);
    for (const href of hrefs) {
      expect(href).not.toMatch(/^\/(onboarding|editor|practice|words|expressions|settings|join|dev)(\/|$|#|\?)/);
    }
    expect(html).not.toContain("Start practising");
    expect(html).not.toContain("every text field");
    expect(html).toContain("recall it from a situation");
    // The worked practice example on the page itself.
    expect(html).toContain("One practice round, from a sample example");
    expect(html).toContain("Saved from your writing");
    expect(html).toContain(">push back<");
    expect(html).toContain("Your manager wants to start the project on Monday");
    expect(html).toContain("To move something to a later time.");
    expect(html).toContain("Could we push back the start date until next Thursday?");
    expect(html).not.toMatch(/Meta|Muse|OpenRouter/);
  });

  it("defines every landing-* class the page renders, including the practice example", () => {
    const css = readFileSync(path.join(process.cwd(), "src/features/landing/landing.css"), "utf8");
    const html = renderToStaticMarkup(createElement(Landing));
    const classes = new Set(
      [...html.matchAll(/class="([^"]+)"/g)]
        .flatMap((match) => match[1].split(/\s+/))
        .filter((name) => name.startsWith("landing")),
    );
    expect([...classes]).toEqual(expect.arrayContaining(["landing-example", "landing-example-steps"]));
    for (const name of classes) expect(css, `definition for .${name}`).toContain(`.${name}`);
  });

  it("keeps the landing header quiet and public pages clear of demo links", () => {
    expect(renderToStaticMarkup(createElement(AppHeader))).toBe("");
    for (const pathname of ["/privacy", "/install", "/download/not-ready/mac"]) {
      mocks.pathname = pathname;
      const html = renderToStaticMarkup(createElement(AppHeader));
      expect(html).toContain('href="/"');
      expect(html).not.toMatch(/href="\/(editor|practice|expressions|settings)"/);
    }
    mocks.pathname = "/editor";
    const html = renderToStaticMarkup(createElement(AppHeader));
    expect(html).toMatch(/<a(?=[^>]*href="\/editor")(?=[^>]*aria-current="page")[^>]*>/);
  });
});
