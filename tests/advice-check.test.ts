// No advice on the screen holds a mistake. The real device checker reads what
// advice would leave behind; only the model's answers are written by hand.
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { LocalLinter } from "harper.js";
import type { Suggestion } from "@/shared/contracts";
import { AdviceCheck, isWordSwap } from "@/shared/writing/advice-check";
import { mergeCheckSuggestions, SentenceCheckSession } from "@/shared/writing/check-pipeline";
import { collectLints, createLinter } from "@/shared/writing/harper-lint";
import { mapLints } from "@/shared/writing/local-lint";

// Every test reads several texts with the real checker, which is slow on a busy
// machine. What the tests look at is the answer, not how fast it comes.
vi.setConfig({ testTimeout: 30_000 });

let linter: LocalLinter;
beforeAll(async () => {
  const { binaryInlined } = await import("harper.js/binaryInlined");
  linter = await createLinter(binaryInlined);
}, 60_000);
const lint = async (text: string) => mapLints(text, await collectLints(linter, text));

const FIRST = "Yesterday I go to the shop and buyed two apple. My sister are very happy about it.";
const LAST = "I want to discuss about our plans for the summer.";
const TEXT = `${FIRST} ${LAST}`;

function advice(text: string, original: string, replacement: string, extra: Partial<Suggestion> = {}): Suggestion {
  const start = text.indexOf(original);
  return { id: `ai-${original.length}`, source: "ai", category: "style", start, end: start + original.length, original, replacement,
    reason: "test", meaningChange: false, meaning: null, ...extra };
}

// What a person sees once every check has answered.
async function shown(text: string, model: Suggestion[], options: { dismissed?: (item: Suggestion) => boolean; dictionary?: string[] } = {}) {
  const inFlight = new Set<Promise<readonly Suggestion[] | null>>();
  const check = new AdviceCheck((candidate) => {
    const answer = lint(candidate);
    inFlight.add(answer);
    void answer.then(() => inFlight.delete(answer), () => inFlight.delete(answer));
    return answer;
  }, () => undefined);
  const locals = await lint(text);
  const now = () => mergeCheckSuggestions(text, locals, check.review(text, model, options.dictionary), options.dismissed, options.dictionary);
  const early = now().filter((item) => item.source === "ai" && item.category !== "error");
  for (;;) {
    now();
    const pending = [...inFlight];
    if (pending.length === 0) break;
    await Promise.allSettled(pending);
  }
  return { early, list: now(), advice: now().filter((item) => item.source === "ai" && item.category !== "error").map((item) => item.replacement) };
}

describe("the text of Dec 25", () => {
  const FLAWED = "I'd like to discuss about our plans for the summer.";

  it("shows mistakes first and the clean rewrite after the corrections", async () => {
    const { list } = await shown(TEXT, [advice(TEXT, LAST, FLAWED)]);
    expect(list.map((item) => [item.category, item.original])).toEqual([
      ["error", "buyed"], ["error", "discuss about"], ["style", LAST],
    ]);
  });

  it("never shows a green text with the mistake in it, not from a stored answer either", async () => {
    const heavy = "It is my wish that we discuss about our plans for the summer in the near future.";
    const flawed = "I want us to discuss about our summer plans soon.";
    const session = new SentenceCheckSession();
    session.complete(session.takeMemory(heavy)!, [advice(heavy, heavy, flawed)], "stored");
    const stored = session.results(heavy).map((item) => item.suggestion);
    expect((await shown(heavy, stored)).advice).toEqual(["I want us to discuss our summer plans soon."]);
    // The person says "discuss about" is fine: the advice is still clean.
    const { early, advice: later } = await shown(heavy, stored, { dismissed: (item) => item.source === "local" });
    expect(early).toEqual([]);
    expect(later).toEqual(["I want us to discuss our summer plans soon."]);
  });

  it("offers no synonym once the mistake is fixed", async () => {
    const fixed = LAST.replace("discuss about", "discuss");
    expect((await shown(fixed, [advice(fixed, fixed, FLAWED)])).advice).toEqual([]);
  });
});

describe("the text advice would leave behind", () => {
  const heavy = "Due to the fact that Priyanshu was ill, the installation of the parts was not started by us.";

  it("is shown as it is when it is clean, with names the person wrote", async () => {
    const clear = "Priyanshu was ill, so we did not start installing the parts.";
    expect((await shown(heavy, [advice(heavy, heavy, clear)])).advice).toEqual([clear]);
  });

  it("is not shown when a word in it is misspelled: that has no certain fix", async () => {
    expect((await shown(heavy, [advice(heavy, heavy, "Priyanshu was ill, so we did not begining installing the parts.")])).advice).toEqual([]);
  });

  it("is checked for a word to learn too", async () => {
    const text = "We have to move the call to a later date.";
    const word = (replacement: string) => advice(text, "move the call to a later date", replacement,
      { origin: "learning", category: "expression", word: { text: "postpone", rank: 0 } });
    expect((await shown(text, [word("postpone the call")])).advice).toEqual(["postpone the call"]);
    expect((await shown(text, [word("postpone the the call")])).advice).toEqual([]);
  });

  it("stays hidden while this device cannot check it, and is asked about again later", async () => {
    let up = false;
    let asked = 0;
    let finishAnswer!: () => void;
    const answerArrived = new Promise<void>((resolve) => { finishAnswer = resolve; });
    const clear = "Priyanshu was ill, so we did not start installing the parts.";
    const check = new AdviceCheck(async () => { asked += 1; return up ? [] : null; }, finishAnswer);
    const review = () => check.review(heavy, [advice(heavy, heavy, clear)]);
    expect(review()).toEqual([]);
    await vi.waitFor(() => expect(asked).toBe(3), { timeout: 30_000, interval: 5 });
    up = true;
    expect(review()).toEqual([]);
    await answerArrived;
    expect(review()).toHaveLength(1);
  });
});

describe("a correct sentence", () => {
  it("gets no other words for a part of it, only corrections, a clearer sentence and own words", () => {
    const text = "Running late, be there in ten.";
    const list = [advice(text, "Running late", "Delayed", { category: "expression" }), advice(text, "in ten", "in ten minutes")];
    expect(mergeCheckSuggestions(text, [], list)).toEqual([]);
    const local = { ...advice(text, "be there", "arrive"), source: "local" as const };
    expect(mergeCheckSuggestions(text, [local], [])).toEqual([]);
  });

  it("is told apart from a heavy one by how much changes", () => {
    expect(isWordSwap("I want to discuss our plans for the summer.", "I'd like to discuss our plans for the summer.")).toBe(true);
    expect(isWordSwap("Thank you for your quick reply.", "Thank you for your prompt reply.")).toBe(true);
    expect(isWordSwap("I want to make the clarification that the price is current.", "I want to clarify that the price is current.")).toBe(false);
    expect(isWordSwap("My phone sat down, so I missed it.", "My phone ran out of battery, so I missed it.")).toBe(false);
  });
});
