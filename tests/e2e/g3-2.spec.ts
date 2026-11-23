import { activeExercise, appUrl, createStandaloneWordPractice, expect, savedPracticeItem, screenshot, test, VIEWPORTS } from "./g3/fixtures";

test.describe("G3 practice answer mock trace", () => {
  for (const viewport of VIEWPORTS) {
    test(`a generated distractor reveals the saved target (${viewport.name})`, async ({ g3Page: page }, testInfo) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await createStandaloneWordPractice(page, "how many", "asking about a count", "known_unused");
      const current = await activeExercise(page);
      const saved = savedPracticeItem(current.sessionId, current.exercise.exerciseId);

      expect(current.exercise.taskType).toBe("cloze");
      expect(current.exercise.answerMode).toBe("choice");
      expect(current.exercise.options).toContain("resolve");
      expect(current.exercise.sentence).toMatch(/billing issue|scheduling conflict/);
      expect(saved).toEqual({ word: "how many", meaning: "asking about a count" });

      const answerResponse = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith("/answers"));
      await page.getByRole("radio", { name: "resolve", exact: true }).check();
      await page.getByRole("button", { name: "Check answer" }).click();
      const response = await answerResponse;
      expect(response.ok()).toBe(true);
      const body = await response.json() as { answer: { word: string; meaning: string; correct: boolean } };
      expect(body.answer).toMatchObject({ word: saved.word, meaning: saved.meaning, correct: false });
      const session = page.getByRole("region", { name: "Practice session" });
      await expect(session.getByRole("heading", { name: "how many", exact: true })).toBeVisible();
      await expect(session).toContainText("asking about a count");
      await screenshot(page, testInfo, `G3-2-mock-answer-trace-${viewport.name}.png`);
    });
  }
});
