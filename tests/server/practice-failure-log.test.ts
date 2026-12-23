import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelHttpError, ModelOutputError } from "@/server/models/errors";
import { logPracticeFailure } from "@/server/practice/log";

const DIR = path.resolve(__dirname, "../../src/server/practice");

afterEach(() => vi.restoreAllMocks());

describe("practice failure log", () => {
  it("is written first in every catch block of the practice server code", () => {
    const missing: string[] = [];
    for (const file of readdirSync(DIR).filter((name) => name.endsWith(".ts"))) {
      const source = readFileSync(path.join(DIR, file), "utf8");
      for (const match of source.matchAll(/\bcatch\s*(?:\((\w+)\)\s*)?\{/g)) {
        const body = source.slice(match.index + match[0].length).trimStart();
        if (!match[1] || !body.startsWith(`logPracticeFailure("`)) {
          missing.push(`${file}:${source.slice(0, match.index).split("\n").length}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it("names the error and fixed codes, never its message", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    logPracticeFailure("step", new ModelHttpError(429, 12), { sessionId: "s1", itemId: "i1" });
    logPracticeFailure("step", new ModelOutputError("invalid_output", null, 0));
    logPracticeFailure("step", Object.assign(new Error("my private sentence"), { code: "has private words" }));
    logPracticeFailure("step", "my private sentence");
    expect(warn.mock.calls.map(([, body]) => JSON.parse(String(body)) as object)).toEqual([
      { step: "step", sessionId: "s1", itemId: "i1", error: "ModelHttpError", status: 429 },
      { step: "step", error: "ModelOutputError", reason: "invalid_output" },
      { step: "step", error: "Error" },
      { step: "step", error: "string" },
    ]);
  });
});
