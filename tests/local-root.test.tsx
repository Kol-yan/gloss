import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { LocalRoot } from "@/features/landing/local-root";
import { loadConfig, isEmbeddedLocalModeActive } from "@/server/config";

vi.mock("@/features/landing/capture-handoff", () => ({ CaptureHandoff: () => createElement("i", { "data-handoff": "" }) }));

describe("local engine root", () => {
  // The extension's "Check with gloss" opens this address with the text in the fragment.
  it("hands selected text on to the editor", () => {
    expect(renderToStaticMarkup(createElement(LocalRoot))).toContain("data-handoff");
  });

  it("links to Editor, Practice, My words and Settings", () => {
    const html = renderToStaticMarkup(createElement(LocalRoot));
    expect(html).toContain('href="/editor"');
    expect(html).toContain('href="/practice"');
    expect(html).toContain('href="/expressions"');
    expect(html).toContain('href="/settings"');
    expect(html).toContain("Editor");
    expect(html).toContain("Practice");
    expect(html).toContain("My words");
    expect(html).toContain("Settings");
    expect(html).not.toContain("Download");
  });

  it("is what the root page serves on the learner's own computer, not the download page", () => {
    const page = readFileSync("src/app/page.tsx", "utf8");
    expect(page).toContain("if (isEmbeddedLocalModeActive(config)) return <><FollowMacAppearance known /><LocalRoot /></>;");
  });

  it("is embedded local mode only for a loopback public URL", () => {
    const local = loadConfig({ GLOSSY_EMBEDDED_LOCAL_MODE: "true", GLOSSY_PUBLIC_URL: "http://127.0.0.1:47931" });
    expect(isEmbeddedLocalModeActive(local)).toBe(true);
    const hosted = loadConfig({ GLOSSY_EMBEDDED_LOCAL_MODE: "true", GLOSSY_PUBLIC_URL: "https://gloss.li" });
    expect(isEmbeddedLocalModeActive(hosted)).toBe(false);
    expect(isEmbeddedLocalModeActive(loadConfig({}))).toBe(false);
  });
});
