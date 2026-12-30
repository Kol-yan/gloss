// The texts for the Chrome Web Store promise what the extension does today.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ACCEPT_HINT } from "@/shared/suggestions/ui/suggestion-card";
import { MACOS_MINIMUM } from "@/features/landing/facts";
import { accountLines } from "../extension/lib/status.mjs";

const read = (file: string) => readFileSync(file, "utf8");
const flat = (file: string) => read(file).replace(/\s+/gu, " ");
const manifest = JSON.parse(read("extension/manifest.json")) as { description: string; permissions: string[] };
const listing = flat("extension/store/listing.md");
const permissions = read("extension/store/permissions.md");
const shots = flat("extension/store/screenshots.md");

describe("store texts", () => {
  it("promise no guest access, free allowance or practice on the website", () => {
    for (const file of ["listing", "permissions", "screenshots", "data-disclosure"]) {
      expect(flat(`extension/store/${file}.md`), file).not.toMatch(/guest|free workspace|checks left|day's free|practi[sc]e on gloss\.li|No sign-in/iu);
    }
  });

  it("send nobody to a server of their own", () => {
    for (const file of ["listing", "permissions", "screenshots", "data-disclosure"]) {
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

  it("name the controls as the screens do", () => {
    expect(shots).toContain(`**${ACCEPT_HINT}**`);
    const popup = accountLines({ ok: true, byok: true, aiEnabled: true, origin: "http://127.0.0.1:4000" }).text;
    expect(shots).toContain(`**${popup}**`);
    expect(shots).toContain("**Turn off on localhost**");
    expect(read("extension/popup.js")).toContain("`Turn off on ${site}`");
    expect(shots).toContain("**Check my writing on all sites**");
    expect(read("extension/options.html")).toContain("Check my writing on all sites");
  });
});
