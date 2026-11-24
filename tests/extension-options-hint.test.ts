import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const optionsHtml = readFileSync("extension/options.html", "utf8");
const popupJs = readFileSync("extension/popup.js", "utf8");

function emptyOffSitesHint(): string | undefined {
  const match = /<p[^>]*id="no-off-sites"[^>]*>([^<]+)<\/p>/u.exec(optionsHtml);
  return match?.[1].trim();
}

describe("options empty state for sites where checks are off", () => {
  // The hint points at a control in the popup, so it has to name that control
  // the way the popup itself does. The popup starts with "Turn off on <site>"
  // (and "Turn on on <site>" when off).
  it("names the popup buttons by their real labels", () => {
    expect(popupJs).toContain("Turn off on ${site}");
    expect(popupJs).toContain("Turn on on ${site}");
    expect(emptyOffSitesHint()).toContain("toolbar window");
  });

  it("is one short sentence", () => {
    const hint = emptyOffSitesHint() ?? "";
    expect(hint.length).toBeGreaterThan(0);
    expect(hint.length).toBeLessThan(120);
  });
});
