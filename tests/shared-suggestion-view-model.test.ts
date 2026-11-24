import { describe, expect, it } from "vitest";
import { badgeAccessibleName, compactPosition, openSuggestionCount } from "@/shared/suggestions/view-model";

describe("shared suggestion view model", () => {
  it("counts open suggestions from compact items when present", () => {
    expect(openSuggestionCount({ compactItems: [{}, {}, {}], counts: { checks: 9, ai: 9, learning: 9 } })).toBe(3);
  });

  it("falls back to tab counts without compact items", () => {
    expect(openSuggestionCount({ counts: { checks: 1, ai: 2, learning: 0 } })).toBe(3);
  });

  it("names the badge exactly like the extension widget does", () => {
    expect(badgeAccessibleName(0)).toBe("Open gloss writing suggestions");
    expect(badgeAccessibleName(3)).toBe("Open gloss writing suggestions, 3 open");
  });

  it("reports the compact position for the shown suggestion", () => {
    expect(compactPosition(0, 3)).toEqual({ index: 1, total: 3 });
    expect(compactPosition(2, 3)).toEqual({ index: 3, total: 3 });
  });
});
