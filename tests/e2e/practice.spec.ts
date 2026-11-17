import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import type { Page } from "@playwright/test";
import { expect, saveExpression, test } from "./fixtures";

function savedPracticeItem(sessionId: string, exerciseId: string): {
  answer: string;
  taskType: string;
  word: string;
  meaning: string;
} {
  const dataDir = process.env.GLOSS_E2E_DATA_DIR;
  if (!dataDir) throw new Error("The isolated practice database is unavailable");
  const database = new DatabaseSync(path.join(dataDir, "gloss.db"), { readOnly: true });
  try {
    const row = database.prepare(`SELECT exercise_json, meaning, word_text FROM practice_session_items
      WHERE session_id = ? AND id = ?`).get(sessionId, exerciseId) as {
        exercise_json: string; meaning: string; word_text: string;
      } | undefined;
    if (!row) throw new Error("The practice exercise was not saved");
    const exercise = JSON.parse(row.exercise_json) as { answer?: unknown; taskType?: unknown };
    if (typeof exercise.answer !== "string" || typeof exercise.taskType !== "string") {
      throw new Error("The saved practice exercise is incomplete");
    }
    return { answer: exercise.answer, taskType: exercise.taskType, word: row.word_text, meaning: row.meaning };
  } finally {
    database.close();
  }
}

async function activeExercise(page: Page): Promise<{
  sessionId: string;
  exerciseId: string;
  answerMode: "choice" | "typed" | "output";
}> {
  return page.evaluate(async () => {
    const activeResponse = await fetch("/api/practice/sessions");
    if (!activeResponse.ok) throw new Error("No active practice session");
    const activeBody = await activeResponse.json() as { session: { sessionId: string } | null };
    if (!activeBody.session) throw new Error("No active practice session");
    const nextResponse = await fetch(`/api/practice/sessions/${activeBody.session.sessionId}/next`);
    if (!nextResponse.ok) throw new Error("No active practice exercise");
    const nextBody = await nextResponse.json() as {
      exercise: { exerciseId: string; answerMode: "choice" | "typed" | "output" } | null;
    };
    if (!nextBody.exercise) throw new Error("No active practice exercise");
    return {
      sessionId: activeBody.session.sessionId,
      exerciseId: nextBody.exercise.exerciseId,
      answerMode: nextBody.exercise.answerMode,
    };
  });
}

async function advancePractice(page: Page): Promise<void> {
  await page.getByRole("button", { name: "I don't know" }).click();
  await page.getByRole("button", { name: "Continue" }).click();

  const familiarity = page.getByRole("button", { name: "New to me" });
  const checkAnswer = page.getByRole("button", { name: "Check answer" });
  const summary = page.getByRole("heading", { name: /\d+ of \d+ answers correct/ });
  await expect(familiarity.or(checkAnswer).or(summary)).toBeVisible();
  if (await familiarity.isVisible()) {
    await familiarity.click();
    await expect(checkAnswer.or(summary)).toBeVisible();
  }
}

test("a learner with no due words gets an empty practice session", async ({ editor, page }) => {
  await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Practice" }).click();
  await expect(page).toHaveURL("/practice");
  // Onboarding's known vocabulary leaves room for starter words. Finish those
  // first so the next visit really has no words due today.
  await expect(page.getByRole("button", { name: "Check answer" })).toBeVisible();
  for (let i = 0; i < 8; i += 1) {
    await advancePractice(page);
    const summary = page.getByRole("heading", { name: /\d+ of \d+ answers correct/ });
    await expect(page.getByRole("button", { name: "Check answer" }).or(summary)).toBeVisible();
    if (await summary.isVisible()) break;
  }
  await expect(page.getByRole("heading", { name: /\d+ of \d+ answers correct/ })).toBeVisible();
  await expect(page.getByText(/You spent .+ in this round\./)).toBeVisible();
  const completedTitle = await page.getByRole("heading", { name: /\d+ of \d+ answers correct/ }).innerText();
  await expect(page).toHaveURL("/practice");
  await page.goto("/practice");
  await expect(page.getByRole("heading", { name: completedTitle, exact: true })).toBeVisible();
  await expect(page.getByText("You spent less than a minute in this round.")).toBeVisible();
  await expect(page).toHaveURL("/practice");
  await expect(page.getByRole("button", { name: "Start another round" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Start another round" })).toBeDisabled();
  expect(await page.evaluate(async () => {
    const response = await fetch("/api/practice/sessions");
    if (!response.ok) throw new Error("Could not check for a resumed practice session");
    return (await response.json() as { session: unknown }).session;
  })).toBeNull();

  await page.getByRole("link", { name: "Back to writing" }).click();
  await expect(editor.text).toBeVisible();
});

test("practises a saved expression and gets feedback", async ({ editor, page }) => {
  await saveExpression(editor);

  // Practice can start at any task rung the learner is due for.
  const session = page.getByRole("region", { name: "Practice session" });
  await expect(page.getByRole("button", { name: "Check answer" })).toBeVisible();
  const current = await activeExercise(page);
  const item = savedPracticeItem(current.sessionId, current.exerciseId);
  const answer = current.answerMode === "output"
    ? item.taskType === "define_in_own_words" ? item.meaning : `I can ${item.word} the issue today.`
    : item.answer;
  if (current.answerMode === "choice") {
    await page.getByRole("radio", { name: answer, exact: true }).check();
  } else {
    await page.getByRole("textbox", { name: "Your answer" }).fill(answer);
  }
  await page.getByRole("button", { name: "Check answer" }).click();

  await expect(session).toContainText("Correct");
  await expect(session).toContainText(item.meaning);
  await expect(page.getByRole("button", { name: "Continue" })).toBeVisible();
  await page.getByRole("button", { name: "Continue" }).click();
  const familiarity = page.getByRole("button", { name: "Seen it before" });
  const checkAnswer = page.getByRole("button", { name: "Check answer" });
  await expect(familiarity.or(checkAnswer)).toBeVisible();
  if (await familiarity.isVisible()) await familiarity.click();
  await expect(page.getByRole("button", { name: "Check answer" })).toBeVisible();
});
