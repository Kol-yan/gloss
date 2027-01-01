import { describe, expect, it } from "vitest";
import {
  DEFAULT_SETTINGS,
  displaySite,
  pageChecks,
  readPausedSites,
  withSitePause,
} from "../extension/lib/settings.mjs";

const NOW = 1_800_000_000_000;
const HOUR = 3600_000;

describe("extension site pauses", () => {
  it("sets and clears a one-hour pause for a site", () => {
    const paused = withSitePause(DEFAULT_SETTINGS, "www.example.com", 1, NOW);
    expect(paused.ok).toBe(true);
    expect(paused.checksPausedSites).toEqual({ "www.example.com": NOW + HOUR });

    const cleared = withSitePause({ ...DEFAULT_SETTINGS, checksPausedSites: paused.checksPausedSites }, "www.example.com", 0, NOW + 1000);
    expect(cleared.ok).toBe(true);
    expect(cleared.checksPausedSites).toEqual({});
  });

  it("drops expired pauses when reading the stored map", () => {
    const raw = {
      checksPausedSites: {
        "expired.example": NOW - 1,
        "live.example": NOW + HOUR,
        "not a host": NOW + HOUR,
        "bad-value.example": "soon",
      },
    };
    expect(readPausedSites(raw, NOW)).toEqual({ "live.example": NOW + HOUR });
    expect(readPausedSites(null, NOW)).toEqual({});
    expect(readPausedSites({ checksPausedSites: [] }, NOW)).toEqual({});
  });

  it("shows a site name without a leading www.", () => {
    expect(displaySite("www.example.com")).toBe("example.com");
    expect(displaySite("example.com")).toBe("example.com");
    expect(displaySite("not a host")).toBe("");
    expect(displaySite(null)).toBe("");
  });

  it("reports pausedHere and turns checks back on after the pause expires", () => {
    const settings = {
      ...DEFAULT_SETTINGS,
      checksEnabled: true,
      checksPausedSites: Object.freeze({ "docs.example": NOW + HOUR }),
    };
    const page = { host: "docs.example", origin: "https://docs.example" };

    const paused = pageChecks(settings, page, NOW);
    expect(paused.on).toBe(false);
    expect(paused.pausedHere).toBe(true);
    expect(paused.pausedUntil).toBe(NOW + HOUR);

    const resumed = pageChecks(settings, page, NOW + HOUR + 1);
    expect(resumed.on).toBe(true);
    expect(resumed.pausedHere).toBe(false);
    expect(resumed.pausedUntil).toBeNull();
  });
});
