import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { packageManifest } from "../extension/packaging/build";
import "../extension/packaging/zod-jitless";
import { firefoxManifest, referencedFiles } from "../scripts/extension-package";

const manifest = JSON.parse(readFileSync("extension/manifest.json", "utf8"));

// Differences found when the Firefox package was linted with `web-ext lint`
// and loaded in Firefox. Each one is pinned here so Chrome keeps its manifest.
describe("Firefox package", () => {
  it("has no service worker entry, which Firefox ignores with a warning", () => {
    const firefox = firefoxManifest(manifest);
    expect(firefox.background).toEqual({ type: "module", scripts: ["background.js"] });
    expect(firefox.background).not.toHaveProperty("service_worker");
    expect(referencedFiles(firefox)).toContain("background.js");
  });

  it("keeps the Chrome background unchanged", () => {
    expect(packageManifest(manifest, false, false, "chrome").background)
      .toEqual({ service_worker: "background.js", type: "module" });
  });

  it("declares the Android minimum that supports data-collection consent", () => {
    const settings = firefoxManifest(manifest).browser_specific_settings as {
      gecko: { strict_min_version: string };
      gecko_android: { strict_min_version: string };
    };
    expect(settings.gecko.strict_min_version).toBe("140.0");
    expect(settings.gecko_android.strict_min_version).toBe("142.0");
  });

  it("turns off zod's code-generation probe that Firefox reports as a blocked eval", () => {
    expect(z.config().jitless).toBe(true);
    expect(z.string().parse("ok")).toBe("ok");
  });
});
