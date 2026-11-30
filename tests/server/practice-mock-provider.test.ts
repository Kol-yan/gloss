import { afterEach, describe, expect, it, vi } from "vitest";
import { mockProviderFetch } from "@/server/models/mock-provider";

async function generatedBundle(expression: string, meaning: string, nonce = "abcdef12") {
  const response = await mockProviderFetch("https://mock.invalid/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({
      model: "mock-model",
      messages: [{ role: "user", content: `<expression>${expression}</expression>\n<meaning>${meaning}</meaning>\nVariation nonce: ${nonce}` }],
      response_format: { type: "json_schema", json_schema: { name: "practice_exercise_pool" } },
    }),
  });
  const payload = await response.json() as {
    choices: Array<{ message: { content: string } }>;
  };
  return JSON.parse(payload.choices[0].message.content) as {
    exercises: Array<{ rung: number; answer: string; options: string[] | null; example: string; sentence: string; context: string }>;
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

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

  it("builds clean grammatical sentences for screenshots when asked, and still varies them", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubEnv("GLOSSY_MODEL_MOCK_CLEAN", "true");
    const first = await generatedBundle("resolve", "to find a solution to a problem", "00000001");
    const second = await generatedBundle("resolve", "to find a solution to a problem", "00000002");
    for (const exercise of [...first.exercises, ...second.exercises]) {
      for (const text of [exercise.sentence, exercise.context]) {
        expect(text).not.toMatch(/batch|\(/i);
        if (text) expect(text).toMatch(/^[A-Z].*[.!?]$/);
      }
    }
    expect(first.exercises.map((item) => item.sentence)).not.toEqual(second.exercises.map((item) => item.sentence));
  });

  it("keeps the variation marker by default so repeated generations stay distinct", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const bundle = await generatedBundle("resolve", "to find a solution to a problem");
    expect(bundle.exercises.some((item) => item.sentence.includes("(batch "))).toBe(true);
  });

  it("answers a Russian translation request in Russian, not a placeholder", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const response = await mockProviderFetch("https://mock.invalid/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({
        model: "mock-model",
        messages: [{ role: "user", content: '<translation_request_json>{"targetLanguageCode":"ru","targetLanguageName":"Russian"}</translation_request_json>' }],
        response_format: { type: "json_schema", json_schema: { name: "practice_meaning_translation" } },
      }),
    });
    const payload = await response.json() as { choices: Array<{ message: { content: string } }> };
    const { translation } = JSON.parse(payload.choices[0].message.content) as { translation: string };
    expect(translation).toMatch(/[\u0400-\u04ff]/);
    expect(translation).not.toContain("Simulated");
  });
});
