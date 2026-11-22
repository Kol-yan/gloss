import { describe, expect, it } from "vitest";
import { accessibilityStatus } from "../../desktop/src/accessibility-status";
import type { Permission } from "../../desktop/src/types";

describe("Accessibility permission status", () => {
  it("p5 tracks the live permission state", () => {
    const fakePlatform: { accessibility: Permission } = { accessibility: "missing" };
    expect(accessibilityStatus(fakePlatform.accessibility)).toEqual({ label: "Off", state: "off" });

    fakePlatform.accessibility = "granted";
    expect(accessibilityStatus(fakePlatform.accessibility)).toEqual({ label: "On", state: "on" });
  });
});
