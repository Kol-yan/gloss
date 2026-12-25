import { beforeAll, describe, expect, it } from "vitest";
import type { LocalLinter } from "harper.js";
import { collectLints, createLinter } from "@/shared/writing/harper-lint";
import { mapLints } from "@/shared/writing/local-lint";

// The real device checker: which findings are mistakes and which are advice.
let linter: LocalLinter;
beforeAll(async () => {
  const { binaryInlined } = await import("harper.js/binaryInlined");
  linter = await createLinter(binaryInlined);
}, 60_000);

const find = async (text: string, original: string) =>
  mapLints(text, await collectLints(linter, text)).find((item) => item.original === original);

describe("a finding that fixes the language is a mistake", () => {
  it.each([
    ["I want to discuss about our plans for the summer.", "discuss about", "discuss"],
    ["I will wait untill tomorrow.", "untill", "until"],
    ["This box is to big.", "to", "too"],
    ["I could of gone there.", "could of", "could have"],
    ["We arrived to the airport late.", "to", undefined],
    ["He is more taller than me.", "more taller", "taller"],
    ["Its a nice day.", "Its", "It's"],
    ["He is good in math.", "in", "at"],
    ["We visited three city and it was to cold.", "to", "too"],
    ["I like it  very much.", "  ", " "],
  ])("%s", async (text, original, replacement) => {
    const found = await find(text, original);
    expect(found?.category).toBe("error");
    if (replacement !== undefined) expect(found?.replacement).toBe(replacement);
  });
});

describe("advice about a correct text stays advice", () => {
  it.each([
    ["We read all of the reports.", "all of the"],
    ["I need to find out the price.", "find out"],
    ["This place is very touristic.", "touristic"],
    ["I will do it btw.", "btw"],
    ["He snuck out of the house.", "snuck"],
  ])("%s", async (text, original) => {
    const found = await find(text, original);
    if (original === "btw") expect(found).toBeUndefined();
    else expect(found?.category).toBe("style");
  });
});
