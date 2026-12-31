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

  it("is for desktop Firefox with the built-in consent, where technical data is a choice", () => {
    const settings = firefoxManifest(manifest).browser_specific_settings as { gecko: Record<string, unknown> };
    expect(Object.keys(settings)).toEqual(["gecko"]);
    expect(settings.gecko.strict_min_version).toBe("140.0");
    expect(settings.gecko.data_collection_permissions).toEqual({
      required: ["websiteContent", "personalCommunications"], optional: ["technicalAndInteraction"],
    });
  });

  it("stays out of private windows and asks for no permission it does not use, unlike Chrome", () => {
    const firefox = firefoxManifest(manifest);
    expect(firefox.incognito).toBe("not_allowed");
    expect(firefox.permissions).toEqual(["alarms", "contextMenus", "nativeMessaging", "storage"]);
    const chrome = packageManifest(manifest, false);
    expect(chrome).not.toHaveProperty("incognito");
    expect(chrome.permissions).toContain("scripting");
  });

  it("turns off zod's code-generation probe that Firefox reports as a blocked eval", () => {
    expect(z.config().jitless).toBe(true);
    expect(z.string().parse("ok")).toBe("ok");
  });
});
