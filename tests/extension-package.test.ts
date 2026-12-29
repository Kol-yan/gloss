import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { crc32, inflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildExtensionPackage, buildExtensionPackages, packageManifest } from "../extension/packaging/build";
import { writeExtensionZip } from "../extension/packaging/zip";
import {
  buildVersion,
  checkVersion,
  createZip,
  isPackaged,
  referencedFiles,
  storeManifest,
} from "../scripts/extension-package";

const manifest = JSON.parse(readFileSync("extension/manifest.json", "utf8"));
const brandMarkSource = readFileSync("extension/icons/brand-mark.svg", "utf8");

// Reads an archive through its central directory, as unzip tools do.
function readZip(zip: Buffer): Map<string, string> {
  const end = zip.length - 22;
  expect(zip.readUInt32LE(end)).toBe(0x06054b50);
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  const files = new Map<string, string>();
  for (let i = 0; i < count; i += 1) {
    expect(zip.readUInt32LE(at)).toBe(0x02014b50);
    const method = zip.readUInt16LE(at + 10);
    const crc = zip.readUInt32LE(at + 16);
    const size = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const offset = zip.readUInt32LE(at + 42);
    const name = zip.subarray(at + 46, at + 46 + nameLength).toString("utf8");
    const start = offset + 30 + zip.readUInt16LE(offset + 26) + zip.readUInt16LE(offset + 28);
    const raw = zip.subarray(start, start + size);
    const data = method === 8 ? inflateRawSync(raw) : raw;
    expect(crc32(data)).toBe(crc);
    files.set(name, data.toString("utf8"));
    at += 46 + nameLength;
  }
  return files;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

// Several cases run the real packager. The limit only stops a hang.
describe("extension store package", { timeout: 120_000 }, () => {
  it("leaves documentation, store material and tests out", () => {
    for (const path of ["README.md", "CHANGELOG.md", "store/listing.md", "store/demo.html", "tests/a.js", "lib/a.test.mjs", ".DS_Store", "icons/.keep"]) {
      expect(isPackaged(path), path).toBe(false);
    }
    for (const path of ["background.js", "capture.mjs", "content/field-policy.js", "lib/api.mjs", "icons/icon-128.png", "popup.html"]) {
      expect(isPackaged(path), path).toBe(true);
    }
  });

  it("keeps permissions and drops only the Firefox block from the store manifest", () => {
    const store = storeManifest(manifest);
    expect(store).not.toHaveProperty("browser_specific_settings");
    expect(store.permissions).toEqual(manifest.permissions);
    expect(store.host_permissions).toEqual(manifest.host_permissions);
    expect(store.content_scripts).toEqual(manifest.content_scripts);
    expect(manifest).toHaveProperty("browser_specific_settings");
  });

  it("keeps distinct Chrome and Firefox manifest contracts", () => {
    const chrome = packageManifest(manifest, false);
    const fixedChrome = packageManifest(manifest, false, true);
    const firefox = packageManifest(manifest, false, false, "firefox");
    const fixedFirefox = packageManifest(manifest, false, true, "firefox");
    const firefoxTestHarness = packageManifest(manifest, true, false, "firefox");

    expect(chrome.background).toEqual({ service_worker: "background.js", type: "module" });
    expect(chrome).not.toHaveProperty("browser_specific_settings");
    expect(fixedChrome.key).toBeTruthy();
    // Browsers start the Mac app's helper for this extension ID only. Chromium derives
    // the ID from the key: the first 32 hex digits of its hash, written a to p.
    const id = createHash("sha256").update(Buffer.from(String(fixedChrome.key), "base64")).digest("hex").slice(0, 32)
      .replace(/./gu, (digit: string) => String.fromCharCode(97 + Number.parseInt(digit, 16)));
    expect(readFileSync("desktop/src-tauri/src/browser_link/hosts.rs", "utf8")).toMatch(new RegExp(`EXTENSION_IDS[^;]+; \\d+\\] = \\[[^\\]]*"${id}"`, "u"));

    expect(firefox.background).toEqual({ type: "module", scripts: ["background.js"] });
    expect(firefox.background).not.toHaveProperty("service_worker");
    expect(firefox.browser_specific_settings).toMatchObject({
      gecko: {
        id: "{e29035ac-6fe1-400e-9267-aadecd6a5123}",
        strict_min_version: "140.0",
        data_collection_permissions: manifest.browser_specific_settings.gecko.data_collection_permissions,
      },
    });
    expect(firefox.browser_specific_settings).toMatchObject({ gecko_android: { strict_min_version: "142.0" } });
    expect(firefox).not.toHaveProperty("key");
    expect(fixedFirefox).not.toHaveProperty("key");
    expect(firefox.permissions).toEqual(chrome.permissions);
    expect(firefox.host_permissions).toEqual(chrome.host_permissions);
    expect(firefoxTestHarness.background).toEqual({ type: "module", scripts: ["writing-test-worker.js"] });
    expect(referencedFiles({ ...firefox, background: { scripts: ["firefox-background.js"] } }))
      .toContain("firefox-background.js");
  });

  it("gives the permanent ID key to a build that asks for it", () => {
    const storeBuild = packageManifest(manifest, false);
    const fixedBuild = packageManifest(manifest, false, true);
    const repeatedFixedBuild = packageManifest(manifest, false, true);

    expect(storeBuild).not.toHaveProperty("key");
    expect(fixedBuild.key).toBeTruthy();
    expect(repeatedFixedBuild.key).toBe(fixedBuild.key);
    expect(fixedBuild.permissions).toEqual(storeBuild.permissions);
    expect(fixedBuild.host_permissions).toEqual(storeBuild.host_permissions);
  });

  it("fits the store's summary limit and version format", () => {
    expect(manifest.description.length).toBeLessThanOrEqual(132);
    expect(checkVersion(manifest.version)).toBe(manifest.version);
    for (const bad of ["1.0.0.0.0", "v1", "1.070000", "01.2", 3]) expect(() => checkVersion(bad)).toThrow();
  });

  it("adds the build number to a release and refuses a version that fell behind its name", () => {
    const at = (version: string, version_name: unknown) => ({ version, version_name });
    expect(buildVersion(at("0.1.0", "0.1.0-alpha.1"), "")).toBe("0.1.0");
    expect(buildVersion(at("0.1.0", "0.1.0-alpha.1"), "12")).toBe("0.1.0.12");
    expect(buildVersion(at("0.2.0", "0.2.0"), "65535")).toBe("0.2.0.65535");
    for (const bad of ["0", "012", "1.2", "-1", "x", "65536"]) expect(() => buildVersion(at("0.1.0", "0.1.0"), bad), bad).toThrow();
    expect(() => buildVersion(at("0.1.0", "0.2.0-beta.1"), "12")).toThrow("sync-extension-version");
    expect(() => buildVersion(at("0.1.0", undefined), "12")).toThrow();
  });

  it("shows the full version in Chrome and leaves it out for Firefox", () => {
    expect(packageManifest(manifest, false).version_name).toBe(manifest.version_name);
    expect(packageManifest(manifest, false, false, "firefox")).not.toHaveProperty("version_name");
  });

  it("embeds the approved panel mark instead of loading a page resource", () => {
    const path = brandMarkSource.match(/<path d="([^"]+)"/)?.[1];
    if (!path) throw new Error("Brand mark SVG has no path");
    // The badge and window logo come from the shared icon set, built with DOM
    // calls from the same path, so no page resource is ever loaded for them.
    const badgeSource = readFileSync("src/shared/suggestions/ui/badge.ts", "utf8");
    const joined = [...badgeSource.matchAll(/"([^"]*)"/gu)].map((match) => match[1]).join("");
    expect(joined).toContain(path);
    const iconSource = readFileSync("src/shared/suggestions/ui/icons.ts", "utf8");
    expect(iconSource).toContain("BADGE_BRAND_MARK_PATH");
    expect(iconSource).toContain('createElementNS(SVG_NS, "svg")');
    const panelSource = readFileSync("extension/content/panel.js", "utf8");
    expect(panelSource).toContain("renderBadgeFace");
    expect(panelSource).not.toContain('chrome.runtime.getURL("icons/brand-mark.svg")');
  });

  it("lists every file the manifest points at", () => {
    const files = referencedFiles(manifest);
    expect(files).toContain("background.js");
    expect(files).toContain("content/main.js");
    expect(files).toContain("content/field-policy.js");
    expect(files).toContain("content/browser-ownership.js");
    expect(files).toContain("options.html");
    expect(files).toContain("icons/icon-128.png");
    expect(files).toContain("lib/extension-api.js");
    expect(manifest.content_scripts[0].js[1]).toBe("lib/extension-api.js");
    for (const file of files) expect(isPackaged(file), file).toBe(true);
  });

  it("builds Chrome and Firefox folders beside each other", async () => {
    const parent = await mkdtemp(path.join(tmpdir(), "gloss-package-pair-"));
    const chromeOutput = path.join(parent, "gloss-extension");
    try {
      const { chromeDirectory, firefoxDirectory } = await buildExtensionPackages({ outputDirectory: chromeOutput });
      const chromeManifest = JSON.parse(await readFile(path.join(chromeDirectory, "manifest.json"), "utf8"));
      const firefoxManifest = JSON.parse(await readFile(path.join(firefoxDirectory, "manifest.json"), "utf8"));

      expect(path.basename(chromeDirectory)).toBe("gloss-extension");
      expect(path.basename(firefoxDirectory)).toBe("gloss-extension-firefox");
      expect(path.dirname(firefoxDirectory)).toBe(path.dirname(chromeDirectory));
      expect(chromeManifest).not.toHaveProperty("browser_specific_settings");
      expect(chromeManifest.background).toEqual({ service_worker: "background.js", type: "module" });
      expect(firefoxManifest.background).toEqual({ type: "module", scripts: ["background.js"] });
      expect(firefoxManifest.browser_specific_settings.gecko.strict_min_version).toBe("140.0");
      expect(firefoxManifest.browser_specific_settings.gecko.data_collection_permissions).toEqual(
        manifest.browser_specific_settings.gecko.data_collection_permissions,
      );
      expect(await readFile(path.join(firefoxDirectory, "lib/extension-api.js"), "utf8")).toContain("GlossExtensionApi");
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  it("writes a deterministic archive with checksummed entries", () => {
    const entries = [
      { path: "b.txt", data: Buffer.from("b".repeat(500)) },
      { path: "a/ü.txt", data: Buffer.from("tiny") },
    ];
    const zip = createZip(entries);
    expect(createZip([...entries].reverse()).equals(zip)).toBe(true);
    const files = readZip(zip);
    expect([...files.keys()]).toEqual(["a/ü.txt", "b.txt"]);
    expect(files.get("b.txt")).toBe("b".repeat(500));
    expect(files.get("a/ü.txt")).toBe("tiny");
  });

  it("only permits replacement for the documented fixed extension output", async () => {
    const parent = await mkdtemp(path.join(tmpdir(), "gloss-package-output-"));
    const target = path.join(parent, "preserve-me");
    await mkdir(target);
    await writeFile(path.join(target, "keep.txt"), "existing output");
    try {
      await expect(buildExtensionPackage({ replaceFixedOutput: true }))
        .rejects.toThrow("GLOSS_EXTENSION_OUTPUT_DIR");
      vi.stubEnv("GLOSS_EXTENSION_OUTPUT_DIR", path.join(parent, "configured"));
      await expect(buildExtensionPackage({ outputDirectory: target, replaceFixedOutput: true }))
        .rejects.toThrow("Replacement is allowed only for the fixed extension output directory");
      await expect(buildExtensionPackage({ outputDirectory: target }))
        .rejects.toThrow("Extension output directory must be empty");
      await expect(readFile(path.join(target, "keep.txt"), "utf8")).resolves.toBe("existing output");
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  it("names the source commit only when the build knows it", async () => {
    const parent = await mkdtemp(path.join(tmpdir(), "gloss-package-version-"));
    const versionFile = path.join(parent, "VERSION");
    try {
      const without = path.join(parent, "without");
      await buildExtensionPackage({ outputDirectory: without, versionFile });
      await expect(readFile(path.join(without, "VERSION"), "utf8")).rejects.toThrow("ENOENT");

      await writeFile(versionFile, "0123abc 2026-01-02 03:04\n");
      const named = path.join(parent, "named");
      await buildExtensionPackage({ outputDirectory: named, versionFile });
      await expect(readFile(path.join(named, "VERSION"), "utf8")).resolves.toBe("0123abc 2026-01-02 03:04\n");
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  it("keeps Google Books Ngram attribution in packaged notices", async () => {
    const parent = await mkdtemp(path.join(tmpdir(), "gloss-package-notices-"));
    const output = path.join(parent, "extension-package");
    try {
      await buildExtensionPackage({ outputDirectory: output });
      await expect(readFile(path.join(output, "LICENSE"), "utf8")).resolves.toBe(await readFile("LICENSE", "utf8"));
      await expect(readFile(path.join(output, "THIRD_PARTY_NOTICES.md"), "utf8"))
        .resolves.toBe(await readFile("THIRD_PARTY_NOTICES.md", "utf8"));
      const listing = await readFile(path.join(output, "licenses/README.txt"), "utf8");
      const dataNotice = await readFile(path.join(output, "licenses/google-books-ngram-notice.txt"), "utf8");

      expect(listing).toContain("Google Books Ngram Viewer, English 1-grams v20200217");
      expect(listing).toContain("CC BY 3.0 Unported");
      expect(listing).toContain("compact core/common spelling list for 3-12 character words plus 16 corpus targets");
      expect(listing).toContain("the full frequency table is not bundled");
      expect(listing).toContain("https://storage.googleapis.com/books/ngrams/books/datasetsv3.html");
      expect(dataNotice).toContain("Google Books Ngram Viewer, English 1-gram export, version 20200217");
      expect(dataNotice).toContain("Creative Commons Attribution 3.0 Unported (CC BY 3.0)");
      expect(dataNotice).toContain("sums counts across all years");
      expect(dataNotice).toContain("part-of-speech-tagged, capitalized, and non-letter");
      expect(dataNotice).toContain("3 through 12 characters, plus 16 listed corpus targets");
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });
  it("refuses to wipe a configured folder that is not an earlier package build", async () => {
    const parent = await realpath(await mkdtemp(path.join(tmpdir(), "gloss-package-foreign-")));
    const target = path.join(parent, "foreign");
    await mkdir(target);
    await writeFile(path.join(target, "notes.txt"), "not an extension");
    vi.stubEnv("GLOSS_EXTENSION_OUTPUT_DIR", target);
    try {
      await expect(buildExtensionPackage({ replaceFixedOutput: true }))
        .rejects.toThrow("not an earlier package build");
      await expect(readFile(path.join(target, "notes.txt"), "utf8")).resolves.toBe("not an extension");
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  it("rebuilds the configured folders and keeps the Firefox sibling", async () => {
    const parent = await realpath(await mkdtemp(path.join(tmpdir(), "gloss-package-fixed-")));
    const target = path.join(parent, "chrome-build");
    vi.stubEnv("GLOSS_EXTENSION_OUTPUT_DIR", target);
    try {
      const first = await buildExtensionPackages({ replaceFixedOutput: true });
      expect(first.chromeDirectory).toBe(target);
      expect(first.firefoxDirectory).toBe(`${target}-firefox`);
      await writeFile(path.join(target, "stale.txt"), "old");
      await buildExtensionPackages({ replaceFixedOutput: true });
      await expect(readFile(path.join(target, "stale.txt"), "utf8")).rejects.toThrow();
      await expect(readFile(path.join(target, "manifest.json"), "utf8")).resolves.toContain("version");
    } finally {
      await rm(parent, { recursive: true, force: true });
      await rm(`${target}-firefox`, { recursive: true, force: true });
    }
  });

  it("ships the bundled Harper checker in the release zip, never the test stub", async () => {
    const parent = await mkdtemp(path.join(tmpdir(), "gloss-package-zip-"));
    const zipPath = path.join(parent, "release.zip");
    const storePath = path.join(parent, "store.zip");
    vi.stubEnv("GLOSS_EXTENSION_ZIP_OUT", zipPath);
    vi.stubEnv("GLOSS_EXTENSION_PACKAGE_OUT", "");
    vi.stubEnv("GLOSS_BUILD", "12");
    try {
      await writeExtensionZip();
      vi.stubEnv("GLOSS_EXTENSION_ZIP_OUT", storePath);
      await writeExtensionZip({ storeListing: true });
      const files = readZip(readFileSync(zipPath));
      expect(JSON.parse(files.get("manifest.json") ?? "")).toMatchObject({ version: `${manifest.version}.12`, version_name: manifest.version_name });
      const permanentKey = packageManifest(manifest, false, true).key;
      expect(JSON.parse(files.get("manifest.json") ?? "").key).toBe(permanentKey);
      expect(JSON.parse(readZip(readFileSync(storePath)).get("manifest.json") ?? "")).not.toHaveProperty("key");
      expect(files.has("writing-local-checker.js")).toBe(false);
      expect(files.has("harper_wasm_bg.wasm")).toBe(true);
      expect(files.get("LICENSE")).toBe(await readFile("LICENSE", "utf8"));
      expect(files.get("THIRD_PARTY_NOTICES.md")).toBe(await readFile("THIRD_PARTY_NOTICES.md", "utf8"));
      expect(files.has("licenses/harper.js-LICENSE.txt")).toBe(true);
      const background = files.get("background.js") ?? "";
      expect(background).not.toContain("writing-local-checker");
      expect(background.length).toBeGreaterThan(100_000);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });
});
