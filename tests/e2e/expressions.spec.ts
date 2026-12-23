import type { Page } from "@playwright/test";
import { expect, saveExpression, test } from "./fixtures";

test("saves an expression from a suggestion and lists it", async ({ editor, page }) => {
  await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "My words" }).click();
  // A new learner starts with starter words, so the page lists rows instead of the empty state.
  await expect(page.getByRole("heading", { name: "My words", level: 1 })).toBeVisible();
  await page.goto("/editor");

  await saveExpression(editor);
  // Wait for the first exercise, so leaving the page does not cut its preparation short.
  // Its button reads "Check" for a written task and "Check answer" otherwise.
  await expect(page.getByRole("button", { name: /Check answer|^Check$/ })).toBeVisible();

  // The practice session has no site navigation, so go back to the list directly.
  await page.goto("/expressions");
  await expect(page.getByRole("heading", { name: "My words", level: 1 })).toBeVisible();
  // The row button is named "resolve <stage>"; the pronounce control is named "Pronounce resolve".
  const rowButton = /^resolve\b/;
  const item = page.getByRole("list", { name: "Your words" }).getByRole("listitem")
    .filter({ has: page.getByRole("button", { name: rowButton }) });
  await expect(item).toHaveCount(1);
  // The meaning and the practice history are in the row's details, which open from the row button.
  await item.getByRole("button", { name: rowButton }).click();
  await expect(item.getByRole("button", { name: rowButton })).toHaveAttribute("aria-expanded", "true");
  await expect(item).toContainText("to find a solution to a problem");
  // Accepting a suggestion is help, not knowledge, and is recorded as such.
  await expect(item).toContainText("Used with help");
  await expect(item).toContainText("Used on your own: 0 of 2");
  const activeRule = page.getByText("A word becomes active after you use it on your own twice, at least three days apart.", { exact: true });
  await expect(activeRule).toHaveCount(1);
  await expect(activeRule).toBeVisible();
});

test("practice now from my words opens the new practice with that word in the round", async ({ editor, page }) => {
  await saveExpression(editor);

  await page.goto("/expressions");
  await expect(page.getByRole("heading", { name: "My words", level: 1 })).toBeVisible();
  const item = page.getByRole("list", { name: "Your words" }).getByRole("listitem")
    .filter({ has: page.getByRole("button", { name: /^resolve\b/ }) });
  await item.getByRole("button", { name: /^resolve\b/ }).click();
  const practiceNow = item.getByRole("link", { name: "Practice now" });
  await expect(practiceNow).toBeVisible();
  await practiceNow.click();

  // The same address opens the new round-based practice, not a separate screen.
  await expect(page).toHaveURL(/\/practice\?expression=/);
  const session = page.getByRole("region", { name: "Practice session" });
  await expect(session).toBeVisible();
  await expect(session.getByRole("button", { name: /^Check/ })
    .or(session.getByRole("button", { name: "Start recording" }))
    .or(session.getByRole("heading", { name: /\d+ of \d+ correct/ }))).toBeVisible();

  // Walk to the round summary without answering: spoken tasks are skipped,
  // every other task gets "I don't know", and the summary lists each word.
  const summaryHeading = page.getByRole("heading", { name: /\d+ of \d+ correct/ });
  for (let step = 0; step < 24; step += 1) {
    if (await summaryHeading.isVisible().catch(() => false)) break;
    const clickIfShown = async (locator: ReturnType<Page["getByRole"]>) => {
      if (!(await locator.isVisible().catch(() => false))) return false;
      try {
        await locator.click({ timeout: 3_000 });
        return true;
      } catch {
        return false;
      }
    };
    if (await clickIfShown(page.getByRole("radio", { name: /New to me/ }))) continue;
    if (await clickIfShown(session.getByRole("button", { name: "Skip" }))) continue;
    const dontKnow = session.getByRole("button", { name: /don.t know/i });
    if (await dontKnow.isVisible().catch(() => false)) {
      try {
        await dontKnow.click({ timeout: 3_000 });
        await expect(session.getByRole("button", { name: "Continue", exact: true })).toBeVisible({ timeout: 5_000 });
      } catch { /* the screen moved on; the loop re-reads it */ }
      continue;
    }
    if (await clickIfShown(session.getByRole("button", { name: "Continue", exact: true }))) continue;
    await page.waitForTimeout(250);
  }
  await expect(summaryHeading).toBeVisible();
  await expect(session).toContainText("resolve");
});
