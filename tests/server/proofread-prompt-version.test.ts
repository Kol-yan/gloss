import { readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PROOFREAD_PROMPT_VERSION, proofreadSystemPrompt } from "@/server/proofread/prompt";

const updateMessage = "Prompt changed: bump PROOFREAD_PROMPT_VERSION, run the corpus once, commit the result, then update these hashes.";

function promptHash(mode: "check" | "verify"): string {
  return createHash("sha256").update(proofreadSystemPrompt(mode)).digest("hex");
}

describe("proofread prompt version", () => {
  it("pins the version and both prompt hashes", () => {
    expect(PROOFREAD_PROMPT_VERSION, updateMessage).toBe("proofread-v10");
    expect(promptHash("check"), updateMessage).toBe("9a3b2e03debf2e95c905bce5ba389a891757a0aa1f61de41aae9ed5f94736ecf");
    expect(promptHash("verify"), updateMessage).toBe("f32ca654f5001377f4525a383b791a6911e569135b4f787659aaf4ef96a3b76a");
  });

  it("has a result for the pinned prompt version", async () => {
    let files: string[] = [];
    try {
      files = await readdir(new URL("../../eval/results/", import.meta.url));
    } catch (error) {
      if (typeof error !== "object" || error === null || !("code" in error) || error.code !== "ENOENT") throw error;
    }
    const expected = new RegExp(`^\\d{4}-\\d{2}-\\d{2}-${PROOFREAD_PROMPT_VERSION.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.md$`);
    expect(
      files.some((file) => expected.test(file)),
      "Run the corpus once, commit the result, then update these hashes.",
    ).toBe(true);
  });
});
