import { appUrl, expect, joinAsNewLearner, screenshot, test, VIEWPORTS } from "./fresh-profile";

test.describe("sample notice lifecycle", () => {
  for (const viewport of VIEWPORTS) {
    test(`clears the sample prompt as soon as AI check starts (${viewport.name})`, async ({ freshPage: page }, testInfo) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await joinAsNewLearner(page);
      await page.getByRole("button", { name: "Try a sample" }).click();
      await page.getByRole("button", { name: "A new job" }).click();
      const notice = page.getByText(/^Sample added\./);
      await expect(notice).toBeVisible();
      await screenshot(page, testInfo, `sample-prompt-before-${viewport.name}.png`);

      const checkResponse = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/proofread");
      await page.getByRole("button", { name: "Check with AI" }).click();
      expect((await checkResponse).ok()).toBe(true);
      await expect(notice).toHaveCount(0);
      await screenshot(page, testInfo, `sample-prompt-after-${viewport.name}.png`);
    });
  }
});
