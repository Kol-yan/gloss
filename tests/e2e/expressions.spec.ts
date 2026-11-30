import { expect, saveExpression, test } from "./fixtures";

test("saves an expression from a suggestion and lists it", async ({ editor, page }) => {
  await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "My words" }).click();
  // A new learner starts with starter words, so the page lists rows instead of the empty state.
  await expect(page.getByRole("heading", { name: "My words", level: 1 })).toBeVisible();
  await page.goto("/editor");

  await saveExpression(editor);
  // Wait for the first exercise, so leaving the page does not cut its preparation short.
  // Its button reads "Get feedback" for a written task and "Check answer" otherwise.
  await expect(page.getByRole("button", { name: /Check answer|Get feedback/ })).toBeVisible();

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
