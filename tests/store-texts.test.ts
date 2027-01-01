// The texts for the Chrome Web Store promise what the extension does today.
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MACOS_MINIMUM } from "@/features/landing/facts";

const read = (file: string) => readFileSync(file, "utf8");
const flat = (file: string) => read(file).replace(/\s+/gu, " ");
const manifest = JSON.parse(read("extension/manifest.json")) as { description: string; permissions: string[] };
const listing = flat("extension/store/listing.md");
const permissions = read("extension/store/permissions.md");
const shots = flat("extension/store/screenshots.md");

describe("store texts", () => {
  it("promise no guest access, free allowance or practice on the website", () => {
    for (const file of ["listing", "permissions", "screenshots", "data-disclosure", "firefox"]) {
      expect(flat(`extension/store/${file}.md`), file).not.toMatch(/guest|free workspace|checks left|day's free|practi[sc]e on gloss\.li|No sign-in/iu);
    }
  });

  it("send nobody to a server of their own", () => {
    for (const file of ["listing", "permissions", "screenshots", "data-disclosure", "firefox"]) {
      expect(flat(`extension/store/${file}.md`), file).not.toMatch(/self-hosted|own server|server you run/iu);
    }
  });

  it("say where text goes when a developer sets another address", () => {
    const disclosure = flat("extension/store/data-disclosure.md");
    expect(disclosure).toContain("also one on the internet (HTTPS only)");
    expect(disclosure).toContain("Opens a new tab at `<configured gloss server>/#text=\u2026`, by default the gloss for Mac app");
    expect(flat("extension/store/permissions.md")).toContain("in the editor of gloss for Mac, or at the address the user entered under Advanced");
  });

  it("say what needs the Mac app, and which Mac", () => {
    expect(listing).toContain("need the free gloss app for Mac running on the same computer:");
    expect(listing).toContain(`macOS ${MACOS_MINIMUM} or later`);
    expect(permissions).toContain(`macOS ${MACOS_MINIMUM} or later`);
  });

  it("tell the reviewer about the question after the installation, in the words of its buttons", () => {
    const page = read("extension/consent.html");
    for (const button of ["Turn on checks", "Not now"]) {
      expect(page).toContain(`>${button}</button>`);
      expect(flat("extension/store/data-disclosure.md")).toContain(`**${button}**`);
    }
    expect(read("extension/popup.html")).toContain(">Turn on checks</button>");
    expect(permissions).toContain("After installation, choose Turn on checks on the page that opens");
    // Firefox asks by itself, so its reviewer never sees the page.
    expect(flat("extension/store/firefox.md")).not.toContain("choose Turn on checks");
  });

  it("repeat the summary of the manifest and its length", () => {
    expect(listing).toContain(manifest.description);
    expect(listing).toContain(`${manifest.description.length} characters.`);
  });

  it("give one reason for each permission of the manifest and for no other", () => {
    const rows = [...permissions.matchAll(/^\| `([^`]+)` \| `permissions` \|/gmu)].map((match) => match[1]);
    expect(rows).toEqual(manifest.permissions);
    for (const name of manifest.permissions) expect(permissions).toContain(`\n## ${name}\n`);
    const readme = read("extension/README.md");
    for (const name of manifest.permissions) expect(readme).toContain(`| \`${name}\` |`);
  });

  it("list exactly the pictures in the folder, each 1280 by 800", () => {
    const files = readdirSync("extension/store/screenshots").sort();
    expect([...shots.matchAll(/`(\d-[a-z-]+\.png)`/gu)].map((match) => match[1])).toEqual(files);
    for (const file of files) {
      const png = readFileSync(`extension/store/screenshots/${file}`);
      expect([png.readUInt32BE(16), png.readUInt32BE(20)], file).toEqual([1280, 800]);
    }
  });
});
