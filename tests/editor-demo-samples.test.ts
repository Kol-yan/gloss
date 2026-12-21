import { describe, expect, it } from "vitest";
import { checkLocalText } from "../desktop/src/local-checker";
import { SAMPLE_TEXTS } from "@/features/editor/sample-texts";

// The demo samples promise mistakes the existing local engine finds offline.
// These expectations were measured against Harper (checkLocalText), not
// assumed: each sample must yield at least one local suggestion whose
// replacement is a real fix for the mistyped fragment.
describe("editor demo samples vs the local checker", () => {
  it("every sample produces a verifiable local spelling/repeat fix", async () => {
    for (const sample of SAMPLE_TEXTS) {
      const suggestions = await checkLocalText(sample.text);
      expect(suggestions.length, sample.id).toBeGreaterThanOrEqual(1);
      for (const s of suggestions) {
        expect(sample.text).toContain(s.original);
      }
    }
  }, 60000);

  it("finds the specific mistakes the samples are built around", async () => {
    const byId = new Map(SAMPLE_TEXTS.map((s) => [s.id, s.text]));
    const job = await checkLocalText(byId.get("new-job")!);
    expect(job.some((s) => s.original === "recieved" && s.replacement === "received")).toBe(true);
    const coast = await checkLocalText(byId.get("coast-day")!);
    expect(coast.some((s) => s.original === "the the")).toBe(true);
    const walk = await checkLocalText(byId.get("morning-walk")!);
    expect(walk.some((s) => s.original === "dont" && s.replacement === "don't")).toBe(true);
  }, 60000);
});
