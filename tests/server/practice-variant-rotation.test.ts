import { describe, expect, it } from "vitest";
import {
  DEFAULT_REUSE_AFTER_MS,
  pickVariant,
  type VariantCandidate,
} from "@/server/practice/variant-rotation";

const NOW = Date.parse("2026-11-13T00:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;

function v(over: Partial<VariantCandidate> & { id: string }): VariantCandidate {
  return {
    shownCount: 0,
    lastShownAt: null,
    ...over,
  };
}

describe("pickVariant", () => {
  it("prefers the least-shown variant for even rotation", () => {
    const out = pickVariant(
      [v({ id: "a", shownCount: 3 }), v({ id: "b", shownCount: 1 }), v({ id: "c", shownCount: 2 })],
      NOW,
    );
    expect(out?.id).toBe("b");
  });

  it("breaks shownCount ties by least-recently-shown", () => {
    const out = pickVariant(
      [
        v({ id: "a", shownCount: 1, lastShownAt: "2026-10-01T00:00:00.000Z" }),
        v({ id: "b", shownCount: 1, lastShownAt: "2026-09-01T00:00:00.000Z" }),
      ],
      NOW,
    );
    expect(out?.id).toBe("b");
  });

  it("excludes variants inside the 7-day cooldown", () => {
    const fresh = new Date(NOW - 1 * DAY).toISOString();
    const old = new Date(NOW - 10 * DAY).toISOString();
    const out = pickVariant(
      [
        v({ id: "hot", shownCount: 0, lastShownAt: fresh }),
        v({ id: "cold", shownCount: 5, lastShownAt: old }),
      ],
      NOW,
    );
    expect(out?.id).toBe("cold");
  });

  it("falls back to least-recently-shown when every variant is recent", () => {
    const out = pickVariant(
      [
        v({ id: "a", shownCount: 0, lastShownAt: new Date(NOW - 1 * DAY).toISOString() }),
        v({ id: "b", shownCount: 0, lastShownAt: new Date(NOW - 2 * DAY).toISOString() }),
      ],
      NOW,
    );
    expect(out?.id).toBe("b");
  });

  it("returns null for an empty list", () => {
    expect(pickVariant([], NOW)).toBeNull();
  });

  it("breaks identical timestamps by id for a stable order", () => {
    const ts = "2026-10-01T00:00:00.000Z";
    const out = pickVariant(
      [v({ id: "b", shownCount: 1, lastShownAt: ts }), v({ id: "a", shownCount: 1, lastShownAt: ts })],
      NOW,
    );
    expect(out?.id).toBe("a");
  });

  it("honours a custom reuseAfterMs", () => {
    const hourAgo = new Date(NOW - 60 * 60 * 1000).toISOString();
    const opts = { now: NOW, reuse: 30 * 60 * 1000 };
    const out = pickVariant([v({ id: "a", shownCount: 9, lastShownAt: hourAgo })], opts.now, opts.reuse);
    expect(out?.id).toBe("a");
    expect(DEFAULT_REUSE_AFTER_MS).toBe(7 * DAY);
  });
});
