import { describe, expect, it } from "vitest";
import { badgeAccessibleName, compactPosition, decisionForItem, openSuggestionCounts } from "@/shared/suggestions/view-model";

describe("shared suggestion view model", () => {
  it("counts mistakes apart from everything else, over the rows of the window", () => {
    const row = (suggestion: object) => ({ id: "x", suggestion });
    const compactItems = [
      row({ source: "local", category: "error" }), row({ source: "ai", category: "error" }),
      row({ source: "ai", category: "style" }), row({ source: "ai", category: "expression", origin: "learning" }),
    ];
    expect(openSuggestionCounts({ compactItems })).toEqual({ mistakes: 2, hints: 2 });
    expect(openSuggestionCounts(null)).toEqual({ mistakes: 0, hints: 0 });
  });

  it("names the badge exactly like the extension widget does", () => {
    expect(badgeAccessibleName({ mistakes: 0, hints: 0 })).toBe("Open gloss writing suggestions");
    expect(badgeAccessibleName({ mistakes: 3, hints: 1 })).toBe("Open gloss writing suggestions, 3 corrections and 1 suggestion");
  });

  it("reports the compact position for the shown suggestion", () => {
    expect(compactPosition(0, 3)).toEqual({ index: 1, total: 3 });
    expect(compactPosition(2, 3)).toEqual({ index: 3, total: 3 });
  });

  it("builds the same accept and dismiss events on every surface", () => {
    const items = [{ id: "sentence-4" }, { id: "sentence-36" }];
    expect(decisionForItem(items, "sentence-4", "applied")).toEqual({ id: "sentence-4", decision: "applied" });
    expect(decisionForItem(items, "sentence-36", "dismissed")).toEqual({
      id: "sentence-36",
      decision: "dismissed",
    });
  });

  it("drops a decision for an id that is no longer on screen", () => {
    expect(decisionForItem([{ id: "sentence-4" }], "sentence-36", "applied")).toBeNull();
    expect(decisionForItem(null, "sentence-4", "dismissed")).toBeNull();
  });
});
