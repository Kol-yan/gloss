import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NotReady } from "@/features/download/not-ready";
import { hasAnyRelease, resetReleaseCache } from "@/server/releases/latest";

const TITLES = { mac: "The Mac app is not published yet", extension: "The extension is not published yet" } as const;

describe("download not-ready page", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    resetReleaseCache();
  });

  for (const product of ["mac", "extension"] as const) {
    it(`shows the final copy for ${product} without a releases link when none exist`, () => {
      const html = renderToStaticMarkup(createElement(NotReady, { product, hasRelease: false }));
      expect(html).toContain(TITLES[product]);
      expect(html).toContain("No downloadable preview is published yet. The verified route today is building gloss from source.");
      expect(html).toContain("Open the build guide");
      expect(html).not.toContain("Browse all releases on GitHub");
      expect(html).not.toContain("Try again in a little while");
      expect(html).toContain("Install steps");
      expect(html).toContain("Back to gloss");
    });

    it(`shows the releases link for ${product} when a release exists`, () => {
      const html = renderToStaticMarkup(createElement(NotReady, { product, hasRelease: true }));
      expect(html).toContain(TITLES[product]);
      expect(html).toContain("Browse all releases on GitHub");
      expect(html).toContain('href="https://github.com/Kol-yan/gloss/releases"');
    });
  }

  it("hasAnyRelease is false with no releases and true with one", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify([]), { status: 200 })));
    resetReleaseCache();
    await expect(hasAnyRelease(1_000)).resolves.toBe(false);

    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify([{ tag_name: "desktop-v0.1.0", draft: false, assets: [] }]), { status: 200 })));
    resetReleaseCache();
    await expect(hasAnyRelease(2_000)).resolves.toBe(true);
  });

  it("hasAnyRelease ignores drafts and GitHub failures", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify([{ tag_name: "desktop-v0.1.0", draft: true, assets: [] }]), { status: 200 })));
    resetReleaseCache();
    await expect(hasAnyRelease(3_000)).resolves.toBe(false);

    vi.stubGlobal("fetch", vi.fn(async () => new Response("no", { status: 500 })));
    resetReleaseCache();
    await expect(hasAnyRelease(4_000)).resolves.toBe(false);
  });
});
