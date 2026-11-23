import { afterEach, describe, expect, it, vi } from "vitest";
import { mockProviderFetch } from "@/server/models/mock-provider";

async function generatedBundle(expression: string, meaning: string) {
  const response = await mockProviderFetch("https://mock.invalid/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({
      model: "mock-model",
      messages: [{ role: "user", content: `<expression>${expression}</expression>\n<meaning>${meaning}</meaning>\nVariation nonce: abcdef12` }],
      response_format: { type: "json_schema", json_schema: { name: "practice_exercise_pool" } },
    }),
  });
  const payload = await response.json() as {
    choices: Array<{ message: { content: string } }>;
  };
  return JSON.parse(payload.choices[0].message.content) as {
    exercises: Array<{ rung: number; answer: string; options: string[] | null; example: string }>;
  };
}

afterEach(() => vi.restoreAllMocks());

describe("practice generation mock", () => {
  it.each([
    ["get up", "to rise from bed"],
    ["on time", "at the expected hour"],
    ["resolve", "to find a solution to a problem"],
  ])("includes the requested answer for %s in every choice rung", async (expression, meaning) => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const bundle = await generatedBundle(expression, meaning);

    for (const rung of [1, 2, 3]) {
      const exercise = bundle.exercises.find((item) => item.rung === rung)!;
      expect(exercise.options).toHaveLength(4);
      expect(new Set(exercise.options?.map((option) => option.toLocaleLowerCase())).size).toBe(4);
      expect(exercise.options).toContain(exercise.answer);
    }
  });

  it("keeps internal variation markers out of learner-facing examples", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const bundle = await generatedBundle("follow up", "contact someone again about progress");

    for (const exercise of bundle.exercises) {
      expect(exercise.example).not.toMatch(/\(?\bbatch\b/i);
      expect(exercise.example).not.toContain("abcdef12");
    }
  });

});
