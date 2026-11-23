import { appUrl, expect, joinAsNewLearner, screenshot, test, VIEWPORTS } from "./g3/fixtures";

test.describe("G3 provider-key status lifecycle", () => {
  for (const viewport of VIEWPORTS) {
    test(`removes the ready confirmation after forgetting the key (${viewport.name})`, async ({ g3Page: page }, testInfo) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await joinAsNewLearner(page);
      await page.goto(appUrl("/settings"));
      await page.getByRole("textbox", { name: "OpenRouter key" }).fill(["sk", "or", "v1", "e2e-placeholder-key"].join("-"));
      await page.getByRole("button", { name: "Start with my key" }).click();
      const ready = page.getByRole("status").getByText("Your key is ready.", { exact: true });
      await expect(ready).toBeVisible();
      await screenshot(page, testInfo, `G3-5-key-ready-before-forget-${viewport.name}.png`);

      await page.getByRole("button", { name: "Forget key" }).click();
      await expect(ready).toHaveCount(0);
      await expect(page.getByText("Add your OpenRouter key to continue this workspace.", { exact: true })).toBeVisible();
      await screenshot(page, testInfo, `G3-5-key-forgotten-${viewport.name}.png`);
    });
  }
});
