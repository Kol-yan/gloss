import { activeExercise, createStandaloneWordPractice, expect, savedPracticeItem, screenshot, test, VIEWPORTS } from "./fresh-profile";

test.describe("practice answer mock trace", () => {
  for (const viewport of VIEWPORTS) {
    test(`a generated distractor reveals the saved target (${viewport.name})`, async ({ freshPage: page }, testInfo) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await createStandaloneWordPractice(page, "how often", "asking about frequency", "new");
      const current = await activeExercise(page);
      const saved = savedPracticeItem(current.sessionId, current.exercise.exerciseId);

      expect(current.exercise.answerMode).toBe("choice");
      expect(saved).toEqual({ word: "how often", meaning: "asking about frequency" });

      const distractor = current.exercise.options?.find((option) => option !== saved.word && option !== saved.meaning);
      if (!distractor) throw new Error("The exercise has no other option");

      const answerResponse = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith("/answers"));
      await page.getByRole("radio", { name: distractor, exact: true }).check();
      await page.getByRole("button", { name: /^Check/ }).click();
      const response = await answerResponse;
      expect(response.ok()).toBe(true);
      const body = await response.json() as { answer: { word: string; meaning: string; correct: boolean } };
      expect(body.answer).toMatchObject({ word: saved.word, meaning: saved.meaning, correct: false });
      const session = page.getByRole("region", { name: "Practice session" });
      await expect(session.getByRole("heading", { name: "how often", exact: true })).toBeVisible();
      await expect(session).toContainText("asking about frequency");
      await screenshot(page, testInfo, `mock-answer-trace-${viewport.name}.png`);
    });
  }
});
