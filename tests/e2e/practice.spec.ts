import type { Page } from "@playwright/test";
import { expect, saveExpression, test } from "./fixtures";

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
  await expect(page).toHaveURL("/practice");
  await page.goto("/practice");
  await expect(page.getByRole("heading", { name: "0 of 0 answers correct" })).toBeVisible();
  await expect(page.getByText("You spent less than a minute in this round.")).toBeVisible();
  await expect(page).toHaveURL("/practice");
  await expect(page.getByRole("button", { name: "Start another round" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Start another round" })).toBeDisabled();

  await page.getByRole("link", { name: "Back to writing" }).click();
  await expect(editor.text).toBeVisible();
});

test("practises a saved expression and gets feedback", async ({ editor, page }) => {
  await saveExpression(editor);

  // A newly surfaced known-but-unused expression gets a light context task.
  // The answer card then reveals its meaning.
  const session = page.getByRole("region", { name: "Practice session" });
  await expect(session).toContainText("Complete the sentence");
  await expect(session).toContainText("___");
  await page.getByRole("radio", { name: "resolve" }).check();
  await page.getByRole("button", { name: "Check answer" }).click();

  await expect(session).toContainText("Correct");
  await expect(session).toContainText("to find a solution to a problem");
  await expect(page.getByRole("button", { name: "Continue" })).toBeVisible();
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(session).toContainText("How familiar was this expression before today?");
  await page.getByRole("button", { name: "Seen it before" }).click();
  await expect(page.getByRole("button", { name: "Check answer" })).toBeVisible();
});
