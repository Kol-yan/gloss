import { describe, expect, it } from "vitest";
import { checkLocalText } from "../desktop/src/local-checker";

// Diagnostic scenario for the Duet phrase "Yesterday I go to the store and
// buy some milk." (the first sentence of the editor flow fixture): a
// reproducible, runnable breakdown of what each engine does with it, so the
// gap is measured instead of filtered by a one-off phrase rule.
//
// Offline (Harper via desktop/src/local-checker.ts), measured 2026-12-21:
//   "Yesterday I go to the store and buy some milk." -> no suggestions.
//   The tense error needs context ("yesterday" + present tense); Harper's
//   local lints do not cover it, and this scenario deliberately adds NO
//   special-case filter for the phrase.
//
// AI ("Check with AI" / proofread): the expected category is "error" for
// "go"/"buy" (past tense after "yesterday") — the dev-gallery fake in
// src/features/editor/fixtures.ts (FLOW_FIXES flow-1a/flow-1b) encodes
// exactly that expectation. A live provider run is not part of this test:
// it needs a configured key and network, and no percentage of caught errors
// is promised from this single sentence.
//
// The "dont" candidates, measured on the same local engine:
//   "I dont know."      -> error: dont -> don't (correct fix)
//   "She dont like ..." -> error: dont -> don't (spelling fix only; the
//                          grammatical fix would be "doesn't", which the
//                          local checker does not offer)
const PHRASE = "Yesterday I go to the store and buy some milk.";

describe("W120 diagnostic: Yesterday I go...", () => {
  it("offline engine finds nothing in the Duet phrase (documented gap, no phrase filter)", async () => {
    const suggestions = await checkLocalText(PHRASE);
    expect(suggestions).toEqual([]);
  }, 60000);

  it("offline engine fixes dont as spelling in a first-person sentence", async () => {
    const suggestions = await checkLocalText("I dont know.");
    expect(suggestions).toEqual([
      expect.objectContaining({ original: "dont", replacement: "don't", category: "error", source: "local" }),
    ]);
  }, 60000);

  it("offline engine offers only the spelling fix for She dont (grammar needs AI/context)", async () => {
    const suggestions = await checkLocalText("She dont like coffee.");
    expect(suggestions.map((s) => s.replacement)).toEqual(["don't"]);
  }, 60000);
});
