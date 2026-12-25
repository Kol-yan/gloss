import { readFileSync } from "node:fs";
import sharp from "sharp";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(path, "utf8");

async function alphaAt(path: string, fx: number, fy: number): Promise<number> {
  const { data, info } = await sharp(path).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const x = Math.min(info.width - 1, Math.round(fx * info.width));
  const y = Math.min(info.height - 1, Math.round(fy * info.height));
  return data[(y * info.width + x) * 4 + 3];
}

describe("the round mark is the only logo shape", () => {
  it("draws the web header lockup as a round image, not a tile with a letter", () => {
    const component = read("src/components/brand.tsx");
    expect(component).toContain('src="/brand-round.svg"');
    expect(component).not.toContain("<svg");
  });

  it("adds no plate, frame or second round cut to the mark: the file itself is the disc", () => {
    for (const [path, name] of [["src/app/globals.css", "brand-tile"],
      ["desktop/src/styles.css", "brand-tile"], ["desktop/src/general.css", "brand-tile"],
      ["desktop/src/styles.css", "head-logo"], ["desktop/src/styles.css", "island-mark"]] as const) {
      const rules = [...read(path).matchAll(new RegExp(`\\.${name} \\{([^}]*)\\}`, "g"))].map((match) => match[1]);
      expect(rules.length, `${path} ${name}`).toBeGreaterThan(0);
      for (const rule of rules) expect(rule, path).not.toMatch(/background|border|outline|box-shadow|padding/);
    }
  });

  it("keeps the provider tile, with its rounded edge, off images of the mark", () => {
    const css = read("desktop/src/styles.css");
    expect(css).toMatch(/\.settings \.logo:where\(span\) \{[^}]*box-shadow: inset/);
    expect(css).not.toMatch(/\.settings \.logo \{/);
  });

  it("uses the app icon with its light plate on no page", () => {
    for (const path of ["desktop/settings.html", "desktop/panel.html", "desktop/dictation.html", "desktop/badge.html",
      "desktop/card.html", "extension/popup.html", "extension/options.html", "src/components/brand.tsx"]) {
      expect(read(path), path).not.toMatch(/src="[^"]*(?:src-tauri|128x128|icon-128|\/icon\.png)/);
    }
  });

  it("ships round vector assets for the site and the app icon", () => {
    for (const path of ["public/brand-round.svg", "src/app/icon.svg", "desktop/src-tauri/icons/icon.svg"]) {
      const svg = read(path);
      expect(svg, path).toContain("<circle");
      expect(svg, path).not.toMatch(/<rect[^>]*(rx=|fill="#0d7a72")/);
    }
  });

  it.each([
    "extension/icons/icon-16.png",
    "extension/icons/icon-48.png",
    "extension/icons/icon-128.png",
    "extension/icons/icon-problem-128.png",
    "desktop/src-tauri/icons/icon.png",
    "desktop/src-tauri/icons/128x128.png",
    "desktop/src-tauri/icons/tray.png",
    "desktop/src-tauri/icons/tray-problem.png",
  ])("%s has transparent corners and a filled centre of the disc", async (path) => {
    expect(await alphaAt(path, 0.02, 0.02)).toBe(0);
    expect(await alphaAt(path, 0.98, 0.02)).toBe(0);
    expect(await alphaAt(path, 0.02, 0.98)).toBe(0);
    // Template icons knock the glyph out of the disc, so test a point on the disc away from the glyph.
    // The 128 px extension icons keep a 16 px store margin, so the disc starts further in.
    expect(await alphaAt(path, path.includes("-128.png") && path.startsWith("extension") ? 0.2 : 0.12, 0.5)).toBeGreaterThan(200);
  });
});
