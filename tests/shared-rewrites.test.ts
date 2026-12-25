// A clearer version of a sentence beside its corrections, in the core both
// the extension and the Mac app use.
import { describe, expect, it } from "vitest";
import type { Suggestion } from "@/shared/contracts";
import { buildCheckRows, CHECK_BATCH_MAX_SENTENCES, mergeCheckSuggestions, SentenceCheckSession } from "@/shared/writing/check-pipeline";

const WRONG = "Due to the fact that the parts was late, we did not started yet.";
const FIXED = "Due to the fact that the parts were late, we did not start yet.";
const CLEAR = "The parts were late, so we did not start yet.";

function fix(id: string, original: string, replacement: string, extra: Partial<Suggestion> = {}): Suggestion {
  const start = WRONG.indexOf(original);
  return {
    id, source: "ai", category: "error", start, end: start + original.length, original, replacement,
    reason: "test", meaningChange: false, meaning: null, ...extra,
  };
}
const were = fix("were", "was", "were");
const start = fix("start", "started", "start");
const clear = fix("clear", WRONG, CLEAR, { category: "style" });
const ids = (list: Suggestion[]) => list.map(({ id }) => id);

function answered(text: string, suggestions: Suggestion[]) {
  const session = new SentenceCheckSession();
  session.complete(session.take(text)!, suggestions, "hash");
  return session;
}

describe("a correction and a clearer version of the same sentence", () => {
  it("shows the corrections first, from the device or from AI, and never hides one", () => {
    expect(ids(mergeCheckSuggestions(WRONG, [], [were, start, clear]))).toEqual(["were", "start"]);
    const local = { ...were, id: "local", source: "local" as const };
    expect(ids(mergeCheckSuggestions(WRONG, [local], [clear]))).toEqual(["local"]);
  });

  it("shows the clearer version once every correction is dismissed", () => {
    const dismissed = (...gone: string[]) => (item: Suggestion) => gone.includes(item.id);
    expect(ids(mergeCheckSuggestions(WRONG, [], [were, start, clear], dismissed("were")))).toEqual(["start"]);
    expect(ids(mergeCheckSuggestions(WRONG, [], [were, start, clear], dismissed("were", "start")))).toEqual(["clear"]);
    // The model's own copy of a dismissed local fix does not come back in its place.
    const local = { ...were, id: "local", source: "local" as const };
    expect(ids(mergeCheckSuggestions(WRONG, [local], [were], dismissed("local")))).toEqual([]);
  });

  it("shows the clearer version of the corrected sentence after Accept, without another request", () => {
    const session = answered(WRONG, [were, start, clear]);
    const one = WRONG.replace("was", "were");
    expect(session.derive(WRONG, one, [{ start: were.start, end: were.end, replacement: "were" }])).toBe(true);
    expect(mergeCheckSuggestions(one, [], session.results(one).map((item) => item.suggestion)).map((item) => item.replacement)).toEqual(["start"]);
    const at = one.indexOf("started");
    expect(session.derive(one, FIXED, [{ start: at, end: at + 7, replacement: "start" }])).toBe(true);
    const shown = session.results(FIXED).map((item) => item.suggestion);
    expect(shown).toMatchObject([{ category: "style", start: 0, end: FIXED.length, original: FIXED, replacement: CLEAR }]);
    expect(session.take(FIXED)).toBeNull();
  });

  it("sits in a row of its own on the AI tab", () => {
    expect(buildCheckRows(WRONG, [clear])).toMatchObject([{ tab: "ai", group: false, memberIds: ["clear"] }]);
  });
});

describe("answers from before there were clearer versions", () => {
  const old = Array.from({ length: 12 }, (_, index) => `This is the old sentence number ${index + 1} here.`);
  const text = old.join(" ");

  function remembered() {
    const session = new SentenceCheckSession();
    session.complete(session.takeMemory(text)!, [], "hash", [], old.map((_, index) => index));
    return session;
  }

  it("never start a request, and fill one that leaves anyway only up to its size", () => {
    const session = remembered();
    expect(session.take(text)).toBeNull();
    const changed = `${text} She go home now.`;
    const batch = session.take(changed)!;
    expect(batch.sentences[0]).toBe("She go home now.");
    expect(batch.sentences).toHaveLength(CHECK_BATCH_MAX_SENTENCES);
    session.complete(batch, [], "hash");
    // Those are up to date now; the next request takes the rest, once.
    const next = session.take(`${changed} We was here.`)!;
    expect(next.sentences.filter((sentence) => batch.sentences.includes(sentence))).toEqual([]);
    session.complete(next, [], "hash");
    expect(session.take(`${changed} We was here. He have it now.`)!.sentences).toEqual(["He have it now."]);
  });

  it("stay as they are when that request fails", () => {
    const session = remembered();
    session.fail(session.take(`${text} She go home now.`)!);
    expect(session.take(`${text} She go home now. We was here.`)!.sentences).not.toContain(old[0]);
  });
});
