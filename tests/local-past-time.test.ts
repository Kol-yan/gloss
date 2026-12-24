import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { collectLints, createLinter } from "@/features/editor/harper-lint";
import { mapLints } from "@/features/editor/local-lint";
import { pastTimeReplacement } from "@/shared/writing/past-time-agreement";
import { normalizeText } from "@/lib/text";

async function suggestionsFor(text: string) {
  const { binaryInlined } = await import("harper.js/binaryInlined");
  const linter = await createLinter(binaryInlined);
  try {
    const normalized = normalizeText(text);
    return { normalized, suggestions: mapLints(normalized, await collectLints(linter, normalized)) };
  } finally {
    await linter.dispose();
  }
}

function direct(text: string, verb: string, replacement: string): string | null {
  const start = text.indexOf(verb);
  return pastTimeReplacement(text, start, start + verb.length, replacement);
}

const PAST_CASES: Array<[string, string, string]> = [
  ["She go to the shop yesterday.", "go", "went"],
  ["He watch TV last night.", "watch", "watched"],
  ["They try to call her two days ago.", "try", "tried"],
  ["Yesterday she go to the market.", "go", "went"],
  ["Yesterday, she go to the market.", "go", "went"],
  ["She have a party last week.", "have", "had"],
  ["He stop at the corner yesterday.", "stop", "stopped"],
  ["We play chess last Sunday.", "play", "played"],
  ["She buy milk yesterday.", "buy", "bought"],
  ["He take the bus last month.", "take", "took"],
  ["They leave early yesterday.", "leave", "left"],
  ["She write a letter three years ago.", "write", "wrote"],
  ["He speak to me last night.", "speak", "spoke"],
  ["She put the book on the table yesterday.", "put", "put"],
];

const STAY_CASES: Array<[string, string, string]> = [
  ["She go to work every day.", "go", "goes"],
  ["He know what happened yesterday.", "know", "knows"],
  ["She think last week was hard.", "think", "thinks"],
  ["He live here since last year.", "live", "lives"],
  ["She have a car now.", "have", "has"],
  ["He watch TV every evening.", "watch", "watches"],
  ["They try hard always.", "try", "tries"],
  ["She go home today.", "go", "goes"],
  ["She go home tomorrow.", "go", "goes"],
  ["She go to the shop and bought milk yesterday.", "go", "goes"],
  ["She think yesterday was hard.", "think", "thinks"],
  ["We know that she go home today.", "go", "goes"],
  ["He live here from last year.", "live", "lives"],
  ["She go to the shop, yesterday.", "go", "goes"],
  ["She play chess now.", "play", "plays"],
  ["She be happy yesterday.", "be", "is"],
  ["He can go home yesterday.", "can", "cans"],
];

describe("pastTimeReplacement", () => {
  it("returns the past form for a past-time clause", () => {
    for (const [text, verb, past] of PAST_CASES) {
      const third = verb === "have" ? "has" : verb === "go" ? "goes" : verb === "watch" ? "watches" : verb === "try" ? "tries" : verb === "buy" ? "buys" : `${verb}s`;
      expect(direct(text, verb, third), text).toBe(past);
    }
  });

  it("keeps capitalization", () => {
    expect(direct("Go home yesterday.", "Go", "Goes")).toBe("Went");
  });

  it("returns null outside a past-time clause", () => {
    for (const [text, verb, third] of STAY_CASES) {
      expect(direct(text, verb, third), text).toBeNull();
    }
  });

  it("returns null when the offered fix is not the third-person form", () => {
    expect(direct("She go home yesterday.", "go", "went")).toBeNull();
  });
});

const LINT_LIMIT_MS = 180_000;

describe("the real engine", () => {
  it("offers the past form in a past-time clause and the present form elsewhere", async () => {
    const offered: Record<string, string | undefined> = {};
    for (const [text, verb] of [...PAST_CASES, ...STAY_CASES]) {
      const { suggestions } = await suggestionsFor(text);
      offered[text] = suggestions.find((item) => item.original === verb)?.replacement;
    }
    expect(offered["She go to the shop yesterday."]).toBe("went");
    expect(offered["She go to work every day."]).toBe("goes");
    // The engine does not flag every sentence; what it flags must be right.
    for (const [text, , past] of PAST_CASES) expect([undefined, past], text).toContain(offered[text]);
    for (const [text, , present] of STAY_CASES) expect([undefined, present], text).toContain(offered[text]);
    expect(PAST_CASES.filter(([text]) => offered[text]).length).toBeGreaterThanOrEqual(8);
  }, LINT_LIMIT_MS);

  it("changes nothing in the recorded example texts", async () => {
    const cases = (JSON.parse(readFileSync(resolve("eval/proofread-cases.json"), "utf8")) as { cases: Array<{ text: string }> }).cases;
    const bench = readFileSync(resolve("eval/bench/data/proofread.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { text: string });
    const { binaryInlined } = await import("harper.js/binaryInlined");
    const linter = await createLinter(binaryInlined);
    const changed: string[] = [];
    let findings = 0;
    try {
      for (const text of [...cases, ...bench].map((item) => normalizeText(item.text))) {
        for (const lint of await collectLints(linter, text)) {
          findings += 1;
          if (lint.fix?.type === "replace" && pastTimeReplacement(text, lint.start, lint.end, lint.fix.text) !== null) changed.push(text);
        }
      }
    } finally {
      await linter.dispose();
    }
    expect(findings).toBeGreaterThan(50);
    expect(changed).toEqual([]);
  }, LINT_LIMIT_MS);
});
