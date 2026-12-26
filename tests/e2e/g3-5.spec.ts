import { appUrl, expect, screenshot, test, VIEWPORTS, VISITOR_KEY } from "./g3/fixtures";

test.describe("G3 provider-key status lifecycle", () => {
  for (const viewport of VIEWPORTS) {
    test(`removes the ready confirmation after forgetting the key (${viewport.name})`, async ({ g3Page: page }, testInfo) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      // Without an invite: a workspace on the shared demo does not keep a key.
      await page.goto(appUrl("/settings"));
      await page.getByRole("textbox", { name: "Provider key" }).fill(VISITOR_KEY);
      await page.getByRole("button", { name: "Start with my key" }).click();
      const ready = page.getByText("Your provider key is ready in this browser.", { exact: true });
      await expect(ready).toBeVisible();
      await screenshot(page, testInfo, `G3-5-key-ready-before-forget-${viewport.name}.png`);

      await page.getByRole("button", { name: "Forget key" }).click();
      await expect(ready).toHaveCount(0);
      await expect(page.getByText("Add your provider key to continue this workspace.", { exact: true })).toBeVisible();
      await screenshot(page, testInfo, `G3-5-key-forgotten-${viewport.name}.png`);
    });
  }
});
