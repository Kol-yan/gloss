import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Statements of the public documents that a change of the product would make
// false, each next to the place it comes from.
const flat = (file: string) => readFileSync(file, "utf8").replace(/\s+/gu, " ");

describe("public documents", () => {
  it("know no accounts and no gloss of several processes", () => {
    const text = flat("ARCHITECTURE.md");
    expect(text).not.toMatch(/deletes? their account|multi-process|sticky routing|initial sign-in/iu);
    expect(text).toContain("**Forget my texts** or removes the app's data folder");
  });

  it("list notices of what is given away, and only of that", () => {
    const text = flat("THIRD_PARTY_NOTICES.md");
    expect(text).not.toMatch(/The container|Soniox/u);
    expect(text).toContain("`engine/runtime/LICENSE`");
    expect(readFileSync("desktop/scripts/bundle-engine.mjs", "utf8")).toContain('path.join(runtimeDir, "LICENSE")');
    expect(existsSync("desktop/public/provider-logos/lobe-icons/soniox.svg")).toBe(false);
  });

  it("describe the tasks of a rung once", () => {
    const text = flat("docs/learning-loop.md");
    expect(text).not.toContain("Engine rungs");
    expect(text).toContain("| 5\u20136 | write the word from its meaning");
  });

  it("say which run each figure of the models comes from", () => {
    const readme = flat("eval/README.md");
    expect(flat("docs/models.md")).toContain("186 of 200 texts fully right, against 183 for GPT-OSS 120B");
    expect(readme).toContain("The checking row is from 26 December: both models got all 200 texts");
    expect(readme).toContain("stopped at its cost cap after 182 texts");
    expect(flat("eval/results/2026-12-24-proofread-v10.md")).toContain("after 182 of 200 texts");
  });
});
