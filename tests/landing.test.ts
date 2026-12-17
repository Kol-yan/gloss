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
    expect(html).toContain("Chrome extension");
    expect(html).toContain("Source code");
    expect(html).toContain('href="/download/mac"');
    expect(html).toContain('href="/download/extension"');
    expect(html).toContain('href="https://github.com/Kol-yan/gloss"');
    expect(html).toContain('href="/install"');
    expect(html).toContain('href="/privacy"');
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
    expect(html).not.toMatch(/Meta|Muse|OpenRouter/);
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
