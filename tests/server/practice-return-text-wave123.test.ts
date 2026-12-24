import { describe, expect, it } from "vitest";
import { practiceReturnText } from "@/server/practice/sessions";

// Deterministic wave123 S checks: fixed instants, two zones, hour/day
// boundaries. No learner timezone is stored server-side, so the helper takes
// the zone explicitly (UTC default) and the promise is proven per zone.
describe("practice return text (wave123 S)", () => {
  it("never calls a return minutes away 'tomorrow', even across a UTC midnight", () => {
    const now = new Date("2026-12-21T23:58:00.000Z");
    expect(practiceReturnText("2026-12-22T00:00:00.000Z", now)).toBe("later today");
    expect(practiceReturnText("2026-12-22T00:08:00.000Z", now)).toBe("later today");
    // The old ceil-to-days rounding said "tomorrow" for both; the word
    // interval itself (+1 day) still promises tomorrow honestly.
    expect(practiceReturnText("2026-12-22T23:58:00.000Z", now)).toBe("tomorrow");
  });

  it("counts calendar days in the given zone at the day boundary", () => {
    // 2026-12-21T20:00Z is already 2026-12-22 in Pacific/Auckland (+13)
    // but still 2026-12-21 in America/Los_Angeles (-8).
    const now = new Date("2026-12-21T20:00:00.000Z");
    const next = "2026-12-22T20:00:00.000Z"; // exactly +24h
    expect(practiceReturnText(next, now, "Pacific/Auckland")).toBe("tomorrow");
    expect(practiceReturnText(next, now, "America/Los_Angeles")).toBe("tomorrow");
    // Same instant, different promised day per zone near local midnight:
    // 2026-12-22T02:00Z is Dec 22 in Los Angeles, Dec 21 evening... use hour edge:
    const late = new Date("2026-12-21T23:30:00.000Z");
    const soon = "2026-12-22T05:30:00.000Z"; // +6h
    // Auckland local: Dec 22 12:30 -> Dec 22 18:30 = later today.
    expect(practiceReturnText(soon, late, "Pacific/Auckland")).toBe("later today");
    // Los Angeles local: Dec 21 15:30 -> Dec 21 21:30 = later today.
    expect(practiceReturnText(soon, late, "America/Los_Angeles")).toBe("later today");
    // UTC: Dec 21 -> Dec 22 = tomorrow.
    expect(practiceReturnText(soon, late, "UTC")).toBe("tomorrow");
  });

  it("uses whole calendar days beyond the imminent window", () => {
    const now = new Date("2026-12-21T10:00:00.000Z");
    expect(practiceReturnText("2026-12-24T10:00:00.000Z", now)).toBe("in 3 days");
    expect(practiceReturnText("2026-12-21T09:00:00.000Z", now)).toBe("later today");
  });
});
