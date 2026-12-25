import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const html = readFileSync("extension/options.html", "utf8");
const text = html.replace(/<[^>]+>/gu, "").replace(/\s+/gu, " ");

describe("the words on the extension settings page", () => {
  it("has no workspace, allowance or sign-in talk", () => {
    expect(text).not.toMatch(/workspace|allowance|session|hostname/iu);
  });

  it("says honestly where dictionary words go", () => {
    expect(text).not.toMatch(/never leave this browser|stay in this browser|never sent to your/iu);
    expect(text).toContain("the words go to gloss on this Mac, and never to a website or an AI provider");
    expect(readFileSync("src/app/privacy/page.tsx", "utf8").replace(/\s+/gu, " ")).toContain("the words go to gloss on the same Mac");
    for (const file of ["extension/README.md", "extension/store/data-disclosure.md", "extension/store/permissions.md", "ARCHITECTURE.md"]) {
      expect(readFileSync(file, "utf8").replace(/\s+/gu, " "), file).toMatch(/one list with (?:the|that) app|One dictionary serves the Mac app/u);
    }
  });

  it("keeps the server address and the stored data closed until asked for", () => {
    expect(html.match(/<details/gu)).toHaveLength(2);
    expect(html).not.toMatch(/<details[^>]* open/u);
    expect(html.indexOf('id="connection"')).toBeLessThan(html.indexOf("Writing checks"));
  });
});
