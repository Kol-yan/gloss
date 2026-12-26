import { appUrl, createStandaloneWordPractice, expect, screenshot, test, VIEWPORTS } from "./g3/fixtures";

test.describe("G3 word example in My words", () => {
  for (const viewport of VIEWPORTS) {
    test(`shows a natural mock example without an internal marker (${viewport.name})`, async ({ g3Page: page }, testInfo) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await createStandaloneWordPractice(page, "follow up", "contact someone again about progress", "known_unused");
      await page.goto(appUrl("/words"));
      await expect(page.getByRole("heading", { name: "My words" })).toBeVisible();
      const followUp = page.locator("li").filter({ has: page.getByRole("button", { name: /^follow up/ }) }).first();
      await followUp.getByRole("button", { name: /^follow up/ }).click();
      await expect(followUp.getByRole("heading", { name: "Example" })).toBeVisible();
      // The example is the sentence of the word list or one written for a task.
      await expect(followUp).toContainText(/I will follow up tomorrow about the budget\.|We used follow up in the update we sent to the team\.|The note used follow up to explain the next step\.|Their message used follow up when describing the plan\.|I used follow up in my reply to the customer\./);
      await expect(followUp).not.toContainText(/\bbatch\b/i);
      await followUp.scrollIntoViewIfNeeded();
      await screenshot(page, testInfo, `G3-4-my-words-example-${viewport.name}.png`);
    });
  }
});
