import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { NotReady } from "@/features/download/not-ready";
import type { Download } from "@/server/releases/latest";

const NAMES = { mac: "The Mac app", extension: "The extension" } as const;
const render = (product: "mac" | "extension", download?: Download) =>
  renderToStaticMarkup(createElement(NotReady, { product, download }));

describe("download not-ready page", () => {
  for (const product of ["mac", "extension"] as const) {
    it(`says that ${product} is not published only when GitHub has no release of it`, () => {
      const none = render(product, { status: "none" });
      expect(none).toContain(`${NAMES[product]} is not published yet`);
      expect(none).toContain("Open the build guide");
      expect(none).not.toContain("Browse all releases");
      expect(none).toContain(">Install<");
      expect(none).toContain("Back to gloss");

      const unknown = render(product, { status: "unknown" });
      expect(unknown).toContain("We could not reach GitHub");
      expect(unknown).toContain('href="https://github.com/Kol-yan/gloss/releases"');
      expect(unknown).not.toContain("not published yet");

      const waiting = render(product);
      expect(waiting).toContain("checking for a download");
      expect(waiting).not.toContain("not published yet");
    });

    it(`links the file when ${product} was published after the redirect`, () => {
      const html = render(product, { status: "ready", version: "0.1.0-alpha.1", url: "https://github.com/x" });
      expect(html).toContain("0.1.0-alpha.1");
      expect(html).toContain(`href="/download/${product}"`);
    });
  }

  it("names the supported Macs on the Mac page only", () => {
    expect(render("mac", { status: "none" })).toContain("It needs a Mac with Apple silicon.");
    expect(render("extension", { status: "none" })).not.toContain("Intel");
  });
});
