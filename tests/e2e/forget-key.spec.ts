import { appUrl, expect, screenshot, test, VIEWPORTS, VISITOR_KEY } from "./fresh-profile";

test.describe("provider-key status lifecycle", () => {
  for (const viewport of VIEWPORTS) {
    test(`removes the ready confirmation after forgetting the key (${viewport.name})`, async ({ freshPage: page }, testInfo) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      // Straight from Settings, before the workspace has any words.
      await page.goto(appUrl("/settings"));
      await page.getByRole("textbox", { name: "Provider key" }).fill(VISITOR_KEY);
      await page.getByRole("button", { name: "Start with my key" }).click();
      const ready = page.getByText("Your provider key is ready in this browser.", { exact: true });
      await expect(ready).toBeVisible();
      await screenshot(page, testInfo, `key-ready-before-forget-${viewport.name}.png`);

      await page.getByRole("button", { name: "Forget key" }).click();
      await expect(ready).toHaveCount(0);
      await expect(page.getByText("Add a provider key for AI checks and feedback.", { exact: true })).toBeVisible();
      await screenshot(page, testInfo, `key-forgotten-${viewport.name}.png`);
    });
  }
});
