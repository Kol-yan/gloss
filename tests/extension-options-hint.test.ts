import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const optionsHtml = readFileSync("extension/options.html", "utf8");
const popupHtml = readFileSync("extension/popup.html", "utf8");

function labelFor(html: string, id: string): string | undefined {
  const match = new RegExp(`<label[^>]*for="${id}"[^>]*>([^<]+)</label>`, "u").exec(html);
  return match?.[1].trim();
}

function emptyOffSitesHint(): string | undefined {
  const match = /<p[^>]*id="no-off-sites"[^>]*>([^<]+)<\/p>/u.exec(optionsHtml);
  return match?.[1].trim();
}

describe("options empty state for sites where checks are off", () => {
  // The hint points at a control in the popup, so it has to name that control
  // the way the popup itself does.
  it("names the popup switch by its real label", () => {
    const switchLabel = labelFor(popupHtml, "site-off");

    expect(switchLabel).toBe("Check writing on this site");
    expect(emptyOffSitesHint()).toContain(switchLabel!);
  });

  it("does not point at a control with a label the popup never shows", () => {
    expect(emptyOffSitesHint()).not.toContain("Off on this site");
  });
});
