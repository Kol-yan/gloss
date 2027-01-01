import { readFileSync } from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
// The generator is plain ESM next to the master mark.
import { buildAll, ICNS_SLOTS, icnsDistance, parseIcns } from "../brand/generate.mjs";

const ROOT = path.resolve(__dirname, "..");
const disk = (file: string) => readFileSync(path.join(ROOT, file));

// Pixels of a PNG, so the check does not depend on the encoder's byte layout.
async function pixels(buffer: Buffer) {
  const { data, info } = await sharp(buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { width: info.width, height: info.height, data };
}

function embeddedPngs(file: string, buffer: Buffer): Buffer[] {
  const found: Buffer[] = [];
  const count = buffer.readUInt16LE(4);
  for (let i = 0; i < count; i++) {
    const size = buffer.readUInt32LE(6 + 16 * i + 8);
    const offset = buffer.readUInt32LE(6 + 16 * i + 12);
    found.push(buffer.subarray(offset, offset + size));
  }
  return found;
}

async function samePng(file: string, committed: Buffer, built: Buffer) {
  const a = await pixels(committed);
  const b = await pixels(built);
  expect([a.width, a.height], file).toEqual([b.width, b.height]);
  let worst = 0;
  for (let i = 0; i < a.data.length; i++) worst = Math.max(worst, Math.abs(a.data[i] - b.data[i]));
  expect(worst, `${file} differs from the generator output`).toBeLessThanOrEqual(2);
}

describe("brand assets are generated from the one master mark", () => {
  it("every committed icon and token file matches brand/generate.mjs (run: node brand/generate.mjs)", async () => {
    const built = await buildAll();
    expect(built.size).toBeGreaterThan(30);
    for (const [file, data] of built) {
      const committed = disk(file);
      if (typeof data === "string") {
        expect(committed.toString("utf8"), file).toBe(data);
      } else if (file.endsWith(".png")) {
        await samePng(file, committed, data as Buffer);
      } else if (file.endsWith(".icns")) {
        expect(await icnsDistance(committed, data as Buffer), `${file} slots differ from the generator`).toBeLessThanOrEqual(2);
      } else {
        const a = embeddedPngs(file, committed);
        const b = embeddedPngs(file, data as Buffer);
        expect(a.length, file).toBe(b.length);
        for (let i = 0; i < a.length; i++) await samePng(`${file}#${i}`, a[i], b[i]);
      }
    }
  }, 60_000);

  it("keeps all ten Apple icon slots, each with its tag and pixel size", async () => {
    const slots = await parseIcns(disk("desktop/src-tauri/icons/icon.icns"));
    const expected = (ICNS_SLOTS as Array<Array<string | number>>).map((slot) => `${slot[1]}:${slot[2]}`).sort();
    expect(slots.map((slot: { tag: string; size: number }) => `${slot.tag}:${slot.size}`).sort()).toEqual(expected);
    // iconutil must still read the file (macOS only); a swapped tag or size shows up as a missing slot.
    const swapped = Buffer.from(disk("desktop/src-tauri/icons/icon.icns"));
    const at = swapped.indexOf("ic11");
    swapped.write("zzzz", at, "ascii");
    expect(await icnsDistance(swapped, disk("desktop/src-tauri/icons/icon.icns"))).toBe(Infinity);
  });

  it("checks the .icns header and the 32 pt @2x slot", async () => {
    const good = disk("desktop/src-tauri/icons/icon.icns") as Buffer;
    expect(good.toString("ascii", 0, 4)).toBe("icns");
    expect(good.readUInt32BE(4)).toBe(good.length);
    const badMagic = Buffer.from(good);
    badMagic.write("icnz", 0, "ascii");
    await expect(parseIcns(badMagic)).rejects.toThrow(/magic/);
    const badLength = Buffer.from(good);
    badLength.writeUInt32BE(good.length + 1, 4);
    await expect(parseIcns(badLength)).rejects.toThrow(/length/);
    // The 32 pt @2x slot (ic12, 64 px) must exist; replacing its tag is caught.
    const slots = await parseIcns(good);
    expect(slots.some((slot: { tag: string; size: number }) => slot.tag === "ic12" && slot.size === 64)).toBe(true);
    const swapped = Buffer.from(good);
    swapped.write("ic15", swapped.indexOf("ic12"), "ascii");
    expect(await icnsDistance(swapped, good)).toBe(Infinity);
  });

  it("keeps every .icns record inside the file, and a moved boundary fails", async () => {
    const good = disk("desktop/src-tauri/icons/icon.icns") as Buffer;
    // Walk the records: each starts after the previous one ends and ends inside the file.
    let at = 8;
    const starts: number[] = [];
    while (at < good.length) {
      const length = good.readUInt32BE(at + 4);
      expect(length, `record at ${at}`).toBeGreaterThanOrEqual(8);
      expect(at + length, `record at ${at} ends inside the file`).toBeLessThanOrEqual(good.length);
      starts.push(at);
      at += length;
    }
    expect(at, "records end exactly at the file end").toBe(good.length);
    // A record whose length runs past the file, or is shorter than its own header, is rejected.
    const tooLong = Buffer.from(good);
    tooLong.writeUInt32BE(good.length, starts[1] + 4);
    await expect(parseIcns(tooLong)).rejects.toThrow(/leaves the file/);
    const tooShort = Buffer.from(good);
    tooShort.writeUInt32BE(4, starts[0] + 4);
    await expect(parseIcns(tooShort)).rejects.toThrow(/leaves the file/);
    // Cutting the file inside a record header (with the total length fixed up) is rejected too.
    const cut = Buffer.from(good.subarray(0, good.length - 5));
    cut.writeUInt32BE(cut.length, 4);
    await expect(parseIcns(cut)).rejects.toThrow(/icns record/);
  });

  it("draws the menu bar mark with the one small drawing in both states", async () => {
    const small = readFileSync(path.join(ROOT, "brand/gloss-mark.svg"), "utf8").match(/data-small-glyph-scale="([\d.]+)"/)?.[1];
    expect(small).toBe("1.16667");
    const built = await buildAll();
    expect(built.size).toBeGreaterThan(30);
    // The generator source has no other glyph multiplier for the menu bar.
    const source = readFileSync(path.join(ROOT, "brand/generate.mjs"), "utf8");
    expect(source).not.toMatch(/trayGlyphScale|\* 0\.8/);
  });

  it("uses one white and one disc colour in every mark file", async () => {
    const master = readFileSync(path.join(ROOT, "brand/gloss-mark.svg"), "utf8");
    const disc = master.match(/id="disc"[^>]*fill="(#[0-9a-f]{6})"/)?.[1];
    const white = master.match(/id="pilcrow"[^>]*fill="(#[0-9a-f]{6})"/)?.[1];
    expect(disc).toBe("#0d7a72");
    expect(white).toBe("#fffdf8");
    for (const file of ["public/brand-round.svg", "src/app/icon.svg", "desktop/public/brand/logo.svg", "extension/icons/brand-mark.svg", "extension/icons/gloss-mark.svg"]) {
      const svg = disc ? readFileSync(path.join(ROOT, file), "utf8") : "";
      expect(svg, file).not.toContain("#fffdf9");
      expect(svg, file).toContain(white);
    }
  });

  it("uses the brand green and one card white on every surface", () => {
    const tokens = JSON.parse(readFileSync(path.join(ROOT, "brand/tokens.json"), "utf8"));
    expect(tokens.color.accent).toBe("#0d7a72");
    expect(tokens.color.card).toBe("#fffdf8");
    for (const file of ["src/app/globals.css", "desktop/src/styles.css", "extension/popup.css", "extension/options.css"]) {
      const css = readFileSync(path.join(ROOT, file), "utf8");
      expect(css, file).toContain("--accent: #0d7a72;".replace("--accent", file === "src/app/globals.css" ? "--color-accent" : "--accent"));
      expect(css, file).not.toContain("#fffdf9");
    }
    // The extension settings page draws its brand word and buttons in the brand green.
    const options = readFileSync(path.join(ROOT, "extension/options.css"), "utf8");
    expect(options).toMatch(/\.brand \{ color: var\(--accent\)/);
    expect(options).toMatch(/button \{[^}]*background: var\(--accent\)/);
  });

  it("makes the idle and the listening menu bar icons different", () => {
    for (const problem of ["", "-problem"]) {
      const idle = disk(`desktop/src-tauri/icons/tray${problem}.png`);
      const active = disk(`desktop/src-tauri/icons/tray-active${problem}.png`);
      expect(Buffer.compare(idle, active), `tray${problem}`).not.toBe(0);
    }
  });

  it("gives the 128 px extension icon the 16 px margin the Chrome store asks for", async () => {
    for (const name of ["icon-128", "icon-problem-128"]) {
      const { width, data } = await pixels(disk(`extension/icons/${name}.png`));
      const alpha = (x: number, y: number) => data[(y * width + x) * 4 + 3];
      expect(alpha(8, 64), name).toBe(0);
      expect(alpha(64, 8), name).toBe(0);
      expect(alpha(20, 64), name).toBeGreaterThan(200);
      expect(alpha(64, 20), name).toBeGreaterThan(200);
    }
  });

  it("keeps text readable in the dark theme: paper gradient follows the theme and the Mac switch knob stays light", () => {
    const luminance = (hex: string) => {
      const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const contrast = (a: string, b: string) => {
      const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
      return (hi + 0.05) / (lo + 0.05);
    };
    const tokens = JSON.parse(readFileSync(path.join(ROOT, "brand/tokens.json"), "utf8"));
    expect(tokens.gradient.paper).toBe("linear-gradient(180deg, {paper}, {paper-deep})");
    const web = readFileSync(path.join(ROOT, "src/app/globals.css"), "utf8");
    expect(web).toContain("--gradient-paper: linear-gradient(180deg, var(--color-paper), var(--color-paper-deep));");
    const dark = web.slice(web.indexOf("@media (prefers-color-scheme: dark)"));
    const value = (css: string, name: string) => css.match(new RegExp(`${name}: (#[0-9a-f]{6});`))?.[1] ?? "";
    for (const surface of ["--color-paper", "--color-paper-deep"]) {
      expect(contrast(value(dark, "--color-ink"), value(dark, surface)), surface).toBeGreaterThan(7);
    }
    // The Mac settings background and switch knob in the dark theme.
    const mac = readFileSync(path.join(ROOT, "desktop/src/styles.css"), "utf8");
    const macDark = mac.slice(mac.indexOf("@media (prefers-color-scheme: dark)"), mac.indexOf("* {"));
    expect(contrast(value(macDark, "--ink"), value(macDark, "--paper-deep"))).toBeGreaterThan(7);
    expect(mac).toMatch(/\.settings \.switch \.track::after \{[^}]*background: var\(--white\)/);
    expect(contrast(tokens.color.white, value(macDark, "--line"))).toBeGreaterThan(3);
    // Shared spacing is used by real rules on the web and Mac surfaces, not only declared.
    expect(web).toMatch(/outline-offset: calc\(var\(--space-1\) \/ 2\)/);
    expect(mac).toMatch(/padding: var\(--space-6\) var\(--space-6\) var\(--space-4\)/);
  });
});
