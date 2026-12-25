// Dismissed findings of the device check, kept as coded marks.
import { describe, expect, it } from "vitest";
import { markDismissedFindings, writeDismissedFindings } from "../extension/lib/dismissals.mjs";

const SITE = "https://site.test";
const TEXT = "Wait untill Friday.";
const finding = (category: string) => ({ category, original: "untill", replacement: "until", start: 5, end: 11 });

function memory() {
  const stored: Record<string, unknown> = {};
  return {
    get: async (defaults: Record<string, unknown>) => ({ ...defaults, ...stored }),
    set: async (values: Record<string, unknown>) => { Object.assign(stored, values); },
  };
}

describe("dismissed findings of the device check", () => {
  it("keeps a Dismiss from the time when the mistake was filed under style", async () => {
    const storage = memory();
    await writeDismissedFindings("remember", [{ ...finding("style"), lead: "Wait " }], SITE, storage);
    const marked = await markDismissedFindings(TEXT, [finding("error")], SITE, storage);
    expect(marked).toEqual([{ ...finding("error"), dismissed: true }]);
  });

  it("does not mark advice because a mistake with the same words was dismissed", async () => {
    const storage = memory();
    await writeDismissedFindings("remember", [{ ...finding("error"), lead: "Wait " }], SITE, storage);
    expect(await markDismissedFindings(TEXT, [finding("style")], SITE, storage)).toEqual([finding("style")]);
    expect(await markDismissedFindings(TEXT, [finding("error")], "https://other.test", storage)).toEqual([finding("error")]);
  });
});
