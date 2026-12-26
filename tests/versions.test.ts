import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MACOS_MINIMUM } from "@/features/landing/facts";

const root = path.resolve(import.meta.dirname, "..");
const read = (file: string) => readFileSync(path.join(root, file), "utf8");
const json = (file: string) => JSON.parse(read(file));
const manifest = json(".release-please-manifest.json") as Record<string, string>;
const lockVersions = (file: string) => [json(file).version, json(file).packages[""].version];

// The three products are released separately, so only the files of one product
// have to agree with each other.
describe("versions", () => {
  it("are the same in every file of the website", () => {
    expect([json("package.json").version, ...lockVersions("package-lock.json")]).toEqual(Array(3).fill(manifest["."]));
  });

  it("are the same in every file of the extension, with numbers only for browsers", () => {
    const extension = json("extension/manifest.json");
    expect([extension.version_name, read("extension/version.txt").trim()]).toEqual(Array(2).fill(manifest.extension));
    expect(extension.version).toBe(manifest.extension.split("-")[0]);
  });

  it("are the same in every file of the desktop app", () => {
    expect([
      json("desktop/package.json").version,
      ...lockVersions("desktop/package-lock.json"),
      json("desktop/src-tauri/tauri.conf.json").version,
      /^version = "(.+)"$/m.exec(read("desktop/src-tauri/Cargo.toml"))?.[1],
      /name = "gloss-desktop"\nversion = "(.+)"/.exec(read("desktop/src-tauri/Cargo.lock"))?.[1],
    ]).toEqual(Array(6).fill(manifest.desktop));
  });

  // The engine inside the app is a Node program that starts on MACOS_MINIMUM or
  // later. An app that installs on an older system would open and never work.
  it("name one oldest macOS everywhere", () => {
    const oldest = (file: string) => /macOS (\d+(?:\.\d+)*)\s+or\s+later/.exec(read(file))?.[1];
    expect(json("desktop/src-tauri/tauri.conf.json").bundle.macOS.minimumSystemVersion).toBe(MACOS_MINIMUM);
    // The newest entry of the changelog comes first; older ones keep what was true then.
    for (const file of ["README.md", "desktop/README.md", "desktop/CHANGELOG.md"]) {
      expect(oldest(file), file).toBe(MACOS_MINIMUM);
    }
  });

  it("have a changelog entry", () => {
    for (const [dir, version] of Object.entries(manifest)) {
      const headings = read(path.join(dir, "CHANGELOG.md")).split("\n").filter((line) => line.startsWith("## "));
      expect(headings.some((line) => line.replace(/^## \[?/, "").split(/[\] ]/)[0] === version), dir).toBe(true);
      expect(headings).not.toContain("## Unreleased");
    }
  });

  it("move the extension's numeric version along with its full version", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "gloss-version-"));
    try {
      const file = path.join(dir, "manifest.json");
      copyFileSync(path.join(root, "extension/manifest.json"), file);
      const sync = () => execFileSync(process.execPath, [path.join(root, "scripts/sync-extension-version.mjs"), file], { stdio: "pipe" });
      sync();
      expect(readFileSync(file, "utf8")).toBe(read("extension/manifest.json"));
      const rename = (name: string) => writeFileSync(file, readFileSync(file, "utf8").replace(/("version_name": ")[^"]*/, `$1${name}`));
      for (const [name, version] of [["0.2.0-beta.1", "0.2.0"], ["1.0.0", "1.0.0"]]) {
        rename(name);
        sync();
        expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ version, version_name: name });
      }
      rename("next");
      expect(sync).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reach the Mac bundle as numbers plus a build number", () => {
    const run = (build: string) => JSON.parse(execFileSync(process.execPath, [path.join(root, "desktop/scripts/bundle-version.mjs")], { encoding: "utf8", env: { ...process.env, GLOSS_BUILD: build }, stdio: "pipe" }));
    const version = manifest.desktop.split("-")[0];
    expect(run("")).toEqual({ version });
    expect(run("12")).toEqual({ version, bundle: { macOS: { bundleVersion: "12" } } });
    expect(() => run("12-alpha")).toThrow();
  });
});
